import type { ShortResolution } from "../../lib/video/profiles";
import { ConnectFailure, ConnectRunFailure, connectErrorCode, type ConnectStage } from "./failure";
import { findClips } from "../editorial/analysis";
import { generateDirectedCopy, isAudioUsable, transcribeRange, uploadEpisodeAudio, useDirectCaptionAudio } from "../../lib/gemini";
import { alignCues } from "../../lib/video/captionAlignment";
import { displayCues } from "../../lib/video/speakers";
import { sourceClipRange } from "../shorts/checkpoint";
import { loadSettings } from "../../lib/settings";
import { withDeadline } from "../../lib/deadline";
import { readBudget } from "../budget/store";
import { scale } from "../budget/pricing";
import { isPaidGeminiConfigured } from "../../adapters/geminiObservability";
import { blobDigest, candidateIdentity, versionIdentity, DriveSaveError } from "../../lib/driveSave";
import { deliveryDetails, probeShortVideo, shortPostText, type ShortManifest } from "../../lib/shortDelivery";
import { validateAudioOutput } from "../../core/productionAsset";
import type { Instruction } from "./contract";
import { connectDrive } from "./drive";
import { connectStore, executorId, instructionJournalKey, singleExecutor, type Journal } from "./journal";

const clipLib = () => import("../../lib/video/clip");

function extract(file: File, settings: ReturnType<typeof loadSettings>, signal: AbortSignal, purpose: "ai" | "mp3-only") {
  signal.throwIfAborted();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const worker = new Worker(new URL("../../lib/encoder.worker.ts", import.meta.url), { type: "module" });
    function stop() {
      signal.removeEventListener("abort", abort);
      worker.terminate();
    }
    function abort() { stop(); reject(signal.reason); }
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = () => { stop(); reject(new Error("字幕・候補用の音声を変換できません。")); };
    worker.onmessage = ({ data }) => {
      if (data.type === "done") { stop(); resolve(purpose === "ai" ? data.aiMp3 : data.mp3); }
      if (data.type === "error") { stop(); reject(new Error("字幕・候補用の音声を変換できません。")); }
    };
    worker.postMessage({ file, purpose, bitrate: 128, dsp: { ...settings.dsp, trimSilence: false, highPass: false } });
  });
}

export async function runInstruction(input: Instruction, file: File | undefined, folderId: string, token: string, signal: AbortSignal, status: (value: string) => void) {
  if (input.executorId !== await executorId()) throw new Error("この端末に割り当てられた指示ではありません。");
  const direction = input.direction;
  const selected = direction?.outputs;
  const needsCopy = Boolean(selected && (selected.title || selected.description || selected.social));
  return singleExecutor("episode:" + input.episodeId, async () => {
    const attemptStart = performance.now();
    let stageStart = attemptStart;
    let failureStage: ConnectStage = "journal";
    const stage = (next: ConnectStage) => {
      if (next !== failureStage) { failureStage = next; stageStart = performance.now(); }
    };
    const key = instructionJournalKey(input);
    const prior = await connectStore<Journal>(key);
    if (prior && (prior.folderId !== folderId || JSON.stringify(prior.input) !== JSON.stringify(input))) throw new Error("同じ配信回に異なる指示が登録されています。");
    if (prior?.receipt?.saved) return prior.receipt.saved;
    const journal: Journal = prior ?? { input, folderId, startedAt: Date.now(), outputs: {} };
    const videoProfile = journal.videoProfile ??= !direction || prior ? direction?.videoProfile ?? "legacy"
      : direction.videoProfile === "high" ? "high" : "standard";
    const shortResolution: ShortResolution = videoProfile === "standard" ? "sns"
      : videoProfile === "retro" ? 360 : videoProfile === "high" ? 1080 : 720;
    const persist = () => connectStore(key, journal);
    const drive = connectDrive(folderId, token, signal);
    const sourceName = "connect-source-" + input.episodeId + "-" + input.jobId + "-" + input.sourceSha256;
    // Gemini's ledger only accepts UUIDs. Persist the ID before the first request
    // so that interrupted runs and retries share the same accounting history.
    if (!journal.usageId) {
      journal.usageId = crypto.randomUUID();
      journal.legacyUsageIncomplete = Boolean(prior && input.shorts > 0);
    }
    const ledgerId = journal.usageId;
    const usage = async () => {
      const entries = (await readBudget()).entries.filter(entry => entry.episodeId === ledgerId && entry.state !== "cache");
      // Uploads and file-readiness requests do not return generation tokens.
      const generations = entries.filter(entry => entry.model);
      const noGemini = !needsCopy && input.shorts === (direction?.ranges.length ?? 0) && !input.captions;
      const sum = (rows: typeof entries, field: "inputTokens" | "audioTokens" | "outputTokens" | "thinkingTokens" | "estimate") => {
        if (noGemini) return 0;
        if (journal.legacyUsageIncomplete || !rows.length || rows.some(row => row[field] === undefined)) return null;
        return rows.reduce((total, row) => total + (row[field] ?? 0), 0);
      };
      const estimate = sum(entries, "estimate");
      return {
        inputTokens: sum(generations, "inputTokens"), audioTokens: sum(generations, "audioTokens"),
        outputTokens: sum(generations, "outputTokens"), thinkingTokens: sum(generations, "thinkingTokens"),
        geminiRequestsRecorded: entries.length,
        estimatedApiYen: estimate === null ? null : estimate / scale,
      };
    };
    const sendPendingFailure = async (deadline: AbortSignal) => {
      const pending = journal.pendingFailure;
      if (!pending) return;
      const reporter = connectDrive(folderId, token, deadline);
      pending.id ??= await reporter.reserve();
      pending.body ??= new Blob([JSON.stringify({ format: "bridge-connect-status-v3", jobId: input.jobId,
        episodeId: input.episodeId, status: "failed", reason: pending.detail.code, ...pending.detail, usage: await usage(),
        saved: Object.entries(journal.outputs).filter(([, output]) => output.saved).map(([role]) => role),
        publication: "approval-required" })], { type: "application/json" });
      await persist();
      await reporter.save(pending.id, input.jobId, "failure-" + pending.id, pending.body, () => {});
      delete journal.pendingFailure;
      await persist();
    };
    try {
      await persist();
      if (journal.pendingFailure) await withDeadline(signal, 8_000, sendPendingFailure).catch(() => {});
      if (!journal.receipt) {
        if (input.format !== "bridge-connect-v2" && !journal.startReport?.saved) {
          await withDeadline(signal, 8_000, async deadline => {
            const reporter = connectDrive(folderId, token, deadline);
            journal.startReport ??= {
              id: await reporter.reserve(),
              body: new Blob([JSON.stringify({ format: "bridge-connect-status-v3", jobId: input.jobId, episodeId: input.episodeId,
                status: "running", startedAt: new Date(journal.startedAt ?? Date.now()).toISOString(), publication: "approval-required" })],
              { type: "application/json" }),
            };
            await persist();
            journal.startReport.saved = await reporter.save(journal.startReport.id, input.jobId, "started", journal.startReport.body, () => {});
            await persist();
          }).catch(() => {});
        }
        if (input.sourceDriveId) {
          status("Driveから音源を取得・照合しています。");
          file = await drive.downloadAudio(input.sourceDriveId, input.sourceSha256, sourceName, stage);
        }
        stage("source-hash");
        if (!file || !validateAudioOutput(file) || (!input.sourceDriveId && await blobDigest(file, signal) !== input.sourceSha256)) {
          throw new ConnectFailure("source-hash-mismatch", "指示に指定されたMP3・WAVと一致しません。");
        }
        const source = file;
        stage("source-decode");
        const { durationSec } = await (await clipLib()).inspectClipSource(file).catch(error => {
          if (connectErrorCode(error) !== "unexpected") throw error;
          throw new ConnectFailure("source-decode-failed", "音源のデコードまたは長さの確認に失敗しました。");
        });
        if (!Number.isFinite(durationSec) || durationSec < 1 || durationSec > 12 * 3600) throw new ConnectFailure("source-duration", "素材の長さは1秒以上12時間以内です。");
        const settings = loadSettings();

        const ranges = direction?.ranges ?? [];
        if (ranges.some(range => range.endMs > Math.round(durationSec * 1000))) {
          throw new ConnectFailure("short-range-out-of-bounds", "指定したショート区間が音源の長さを超えています。");
        }
        const getAiAudio = async () => {
          if (!settings.apiKey || await isPaidGeminiConfigured()) {
            throw new ConnectFailure("gemini-settings", "候補や文章の生成には無料利用設定のGeminiキーが必要です。");
          }
          if (!journal.aiAudio || !isAudioUsable(journal.aiAudio)) {
            stage("candidate-audio");
            status("Gemini送信用の音声を準備しています。");
            const mp3 = await extract(source, settings, signal, "ai");
            stage("gemini-upload");
            journal.aiAudio = await withDeadline(signal, 45_000,
              deadline => uploadEpisodeAudio(settings.apiKey, mp3, status, undefined, deadline, "audio/mpeg", ledgerId));
            await persist();
          }
          return journal.aiAudio;
        };
        if (input.shorts && !journal.clips) {
          const fixed = ranges.map(() => ({ start: "", end: "", hook: input.title.slice(0, 20), why: "指定区間" }));
          let auto: typeof fixed = [];
          if (input.shorts > ranges.length) {
            const audio = direction ? await getAiAudio() : undefined;
            if (!settings.apiKey || await isPaidGeminiConfigured()) throw new ConnectFailure("gemini-settings", "候補選定には無料利用設定のGeminiキーが必要です。");
            stage("candidate-audio");
            const mp3 = audio ? undefined : await extract(source, settings, signal, "ai");
            stage("gemini-candidates");
            auto = (await findClips({ episodeId: ledgerId, mp3, audio, durationSec, apiKey: settings.apiKey,
              model: settings.model, onStatus: status, signal, shortTheme: direction?.theme, includeSocial: !direction, strictCandidates: !!direction }))
              .filter(clip => {
                const range = sourceClipRange(clip, { start: 0, end: 0 }, durationSec);
                return !ranges.some(fixed => range.startSec * 1000 < fixed.endMs && range.endSec * 1000 > fixed.startMs);
              });
          }
          journal.clips = [...fixed, ...auto].slice(0, input.shorts);
          await persist();
        }
        if (selected && needsCopy && !journal.copy) {
          const audio = await getAiAudio();
          stage("gemini-copy");
          status("指定された文章を生成しています。");
          journal.copy = await generateDirectedCopy({ episodeId: ledgerId, apiKey: settings.apiKey, model: settings.model,
            audio, config: settings.prompt, selected, signal });
          await persist();
        }
        const title = journal.copy?.title ?? input.title;
        const description = journal.copy?.description ?? input.description;
        const social = journal.copy?.social;
        const outputs = [
          ...(journal.clips ?? []).map((clip, i) => ({ key: `short-${i + 1}`, clip, range: ranges[i] })),
          ...(input.feature ? [{ key: "feature", clip: undefined, range: undefined }] : []),
          ...(selected?.mp3 ? [{ key: "mp3", clip: undefined, range: undefined }] : []),
        ];
        for (const { key: role, clip, range } of outputs) {
          signal.throwIfAborted();
          stage("drive-save");
          const output = journal.outputs[role] ??= { id: await drive.reserve() };
          if (output.saved && (!clip || input.format === "bridge-connect-v2" || output.manifest)) continue;
          const started = performance.now();
          // The reserved Drive ID must be durable before any remote write.
          await persist();
          if (!output.saved && !output.body && !output.opfs) {
            if (role === "mp3") {
              stage("mp3-render");
              status("MP3を準備しています。");
              const bytes = file.type === "audio/mpeg" ? file : await extract(file, settings, signal, "mp3-only");
              output.body = bytes instanceof Blob ? bytes : new Blob([bytes], { type: "audio/mpeg" });
            } else if (!clip) {
              stage("mp4-render");
              status("横長動画を生成しています。");
              const { generateLongVideo } = await import("../video/longVideo");
              const result = await generateLongVideo({ file, title, number: input.number, height: videoProfile === "sns" || videoProfile === "high" ? 720 : 360,
                retro: videoProfile === "retro", snsRetro: videoProfile === "standard", signal,
                onProgress: value => status("横長動画 " + Math.floor(value * 100) + "%") });
              output.opfs = result.file.name;
            } else {
              const { prepareCaptionAudio, renderClip, detectCapability } = await clipLib();
              const { startSec, endSec } = range
                ? { startSec: range.startMs / 1000, endSec: Math.min(durationSec, range.endMs / 1000) }
                : sourceClipRange(clip, { start: 0, end: 0 }, durationSec);
              const durationMs = Math.round((endSec - startSec) * 1000);
              if (input.captions && !output.captions) {
                stage("gemini-captions");
                if (!settings.apiKey || await isPaidGeminiConfigured()) throw new ConnectFailure("gemini-settings", "字幕生成には無料利用設定のGeminiキーが必要です。");
                stage("caption-audio");
                const { wav, activity } = await prepareCaptionAudio(file, startSec, endSec, signal);
                stage("gemini-captions");
                const audio = useDirectCaptionAudio(durationMs) ? { wav } : await withDeadline(signal, 45_000,
                  deadline => uploadEpisodeAudio(settings.apiKey, wav, status, undefined, deadline, "audio/wav", ledgerId));
                const raw = await transcribeRange({ episodeId: ledgerId, apiKey: settings.apiKey, model: settings.captionModel || settings.model,
                  durationMs, audio, getWav: async () => wav, glossary: settings.prompt.glossary, onStatus: status, signal });
                stage("caption-alignment");
                output.captions = displayCues(alignCues(raw, activity, durationMs, true), [], {}, durationMs);
                await persist();
              }
              stage("mp4-capability");
              const capability = input.format !== "bridge-connect-v2" ? await detectCapability(shortResolution) : undefined;
              if (input.format !== "bridge-connect-v2" && !capability?.mp4) throw new DOMException("この端末で縦型H.264/AACを書き出せません。", "NotSupportedError");
              const logo = input.format !== "bridge-connect-v2" ? await fetch(new URL("/icon-192.png", location.origin))
                .then(response => response.ok ? response.blob().then(createImageBitmap) : undefined).catch(() => undefined) : undefined;
              try {
                stage("mp4-render");
                const video = await renderClip({ recording: file, startSec, endSec, hook: clip.hook, showName: settings.prompt.showName,
                  episodeNumber: input.number, accent: settings.accentColor, captionCues: output.captions, resolution: shortResolution, signal, capability: capability ?? undefined, logo });
                output.body = video.slice(0, video.size, video.type.split(";")[0]);
                // Read now: the body is dropped once saved, and the TXT/manifest come after the save.
                output.delivery = { videoSpec: await probeShortVideo(output.body), captions: !!output.captions?.length };
                if (input.format !== "bridge-connect-v2") {
                  if (output.body.type !== "video/mp4") throw new DOMException("縦型MP4の生成に失敗しました。", "NotSupportedError");
                  const startMs = Math.round(startSec * 1000), endMs = Math.round(endSec * 1000);
                  const parent = input.feature ? { episodeId: input.episodeId, title, number: input.number } : undefined;
                  output.publisher = {
                    candidateId: await candidateIdentity(file, startMs, endMs, signal),
                    versionId: await versionIdentity({ blob: output.body, parent, title, description: social ?? description, hashtags: [], startMs, endMs }, signal),
                    startMs, endMs,
                  };
                }
              } finally { logo?.close(); }
            }
            output.elapsedMs = Math.round(performance.now() - started);
            await persist();
          }
          stage("drive-save");
          status(role + " 生成済み。Driveへ保存します。");
          const root = output.opfs ? await navigator.storage.getDirectory() : undefined;
          const pub = output.publisher;
          const identity = pub ? { candidateId: pub.candidateId, versionId: pub.versionId } : undefined;
          if (!output.saved) {
            const body = output.body ?? await (await root!.getFileHandle(output.opfs!)).getFile();
            output.saved = await drive.save(output.id, input.jobId, role,
              body.type ? body : body.slice(0, body.size, "video/mp4"), value => status(role + " 保存 " + Math.floor(value * 100) + "%"),
              identity ? { ...identity, studioRole: "video" } : undefined);
            delete output.body;
            delete output.captions;
            const opfs = output.opfs;
            delete output.opfs;
            await persist();
            if (opfs) await root?.removeEntry(opfs).catch(() => {});
          }
          if (pub && identity && !output.manifest) {
            stage("publisher-save");
            output.manifestId ??= await drive.reserve();
            await persist();
            const parent = input.feature ? { episodeId: input.episodeId, title, number: input.number } : undefined;
            const names = { video: `connect-${input.jobId}-${role}.mp4`, manifest: `connect-${input.jobId}-${role}-manifest.json`,
              text: `connect-${input.jobId}-${role}-text.txt` };
            // Still a candidate: CONNECT's automatic production never approves publication.
            const manifest: ShortManifest & { video: { driveFileId: string } } = {
              schemaVersion: 2, status: "pending_owner_approval", ...identity,
              video: { driveFileId: output.id, filename: names.video, mimeType: output.saved.mime }, ...(parent ? { parent } : {}),
              title, description: social ?? description, hashtags: [], range: { startMs: pub.startMs, endMs: pub.endMs },
              ...deliveryDetails({ files: names, parent, rssGuid: null, range: { startMs: pub.startMs, endMs: pub.endMs },
                videoSpec: output.delivery?.videoSpec ?? null, captions: output.delivery?.captions }),
              videoSha256: output.saved.sha256,
            };
            // Journals written before the TXT existed resume without one rather than guessing its content.
            if (output.delivery && !output.text) {
              output.textId ??= await drive.reserve();
              await persist();
              output.text = await drive.save(output.textId, input.jobId, role + "-text",
                new Blob([shortPostText(manifest)], { type: "text/plain" }), () => {}, { ...identity, studioRole: "text" });
              await persist();
            }
            output.manifest = await drive.save(output.manifestId, input.jobId, role + "-manifest",
              new Blob([JSON.stringify(manifest)], { type: "application/json" }), () => {}, { ...identity, studioRole: "manifest" });
            await persist();
          }
        }
        stage("result-save");
        const receipt = { format: "bridge-connect-result-v2", jobId: input.jobId, episodeId: input.episodeId,
          sourceSha256: input.sourceSha256, title, description,
          ...(direction ? { direction, videoProfile, generatedCopy: journal.copy ?? {}, shortfall: input.shorts - (journal.clips?.length ?? 0) } : {}),
          generation: "complete", storage: "complete", publication: "approval-required",
          outputs: outputs.map(({ key: role }) => ({ role, ...journal.outputs[role].saved,
            productionMs: journal.outputs[role].elapsedMs, publisherManifestId: journal.outputs[role].manifest?.driveFileId,
            ...(journal.outputs[role].text ? { publisherTextId: journal.outputs[role].text!.driveFileId } : {}) })),
          elapsedMs: journal.startedAt ? Date.now() - journal.startedAt : null,
          usage: await usage(),
          completedAt: new Date().toISOString() };
        journal.receipt = { id: await drive.reserve(), body: new Blob([JSON.stringify(receipt)], { type: "application/json" }) };
        await persist();
      }
      stage("result-save");
      journal.receipt.saved = await drive.save(journal.receipt.id, input.jobId, "result", journal.receipt.body, () => {});
      await persist();
      if (input.sourceDriveId) await navigator.storage.getDirectory().then(dir => dir.removeEntry(sourceName)).catch(() => {});
      return journal.receipt.saved;
    } catch (error) {
      const now = performance.now();
      const detail = { stage: failureStage, code: connectErrorCode(error), elapsedMs: Math.round(now - attemptStart),
        stageElapsedMs: Math.round(now - stageStart), observedAt: new Date().toISOString() };
      if (input.format !== "bridge-connect-v2" && !journal.pendingFailure) {
        journal.pendingFailure = { detail };
        await persist().catch(() => {});
        if (!signal.aborted && !(error instanceof DriveSaveError && [401, 403, 429].includes(error.status))) {
          await withDeadline(signal, 8_000, sendPendingFailure).catch(() => {});
        }
      }
      if (error instanceof DriveSaveError && error.status === 401) {
        throw new DriveSaveError(401, `${error.message}（${detail.stage} / ${detail.code} / ${detail.elapsedMs}ms）`);
      }
      const message = error instanceof ConnectFailure || error instanceof DriveSaveError
        ? error.message : "制作を中断しました。同じ指示で再試行できます。";
      throw new ConnectRunFailure(detail, `${message}（${detail.stage} / ${detail.code} / ${detail.elapsedMs}ms）`);
    }
  });
}
