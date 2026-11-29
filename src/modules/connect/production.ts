import { findClips } from "../editorial/analysis";
import { transcribeRange, uploadEpisodeAudio, useDirectCaptionAudio } from "../../lib/gemini";
import { alignCues } from "../../lib/video/captionAlignment";
import { displayCues } from "../../lib/video/speakers";
import { sourceClipRange } from "../shorts/checkpoint";
import { loadSettings } from "../../lib/settings";
import { withDeadline } from "../../lib/deadline";
import { readBudget } from "../budget/store";
import { isPaidGeminiConfigured } from "../../adapters/geminiObservability";
import { blobDigest, candidateIdentity, versionIdentity, DriveSaveError } from "../../lib/driveSave";
import { validateAudioOutput } from "../../core/productionAsset";
import type { Instruction } from "./contract";
import { connectDrive } from "./drive";
import { connectStore, executorId, singleExecutor, type Journal } from "./journal";

const clipLib = () => import("../../lib/video/clip");

function extract(file: File, settings: ReturnType<typeof loadSettings>, signal: AbortSignal) {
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
      if (data.type === "done") { stop(); resolve(data.aiMp3); }
      if (data.type === "error") { stop(); reject(new Error("字幕・候補用の音声を変換できません。")); }
    };
    worker.postMessage({ file, purpose: "ai", dsp: { ...settings.dsp, trimSilence: false, highPass: false } });
  });
}

export async function runInstruction(input: Instruction, file: File | undefined, folderId: string, token: string, signal: AbortSignal, status: (value: string) => void) {
  if (input.executorId !== await executorId()) throw new Error("この端末に割り当てられた指示ではありません。");
  return singleExecutor("episode:" + input.episodeId, async () => {
    const key = "episode:" + input.episodeId;
    const prior = await connectStore<Journal>(key);
    if (prior && (prior.folderId !== folderId || JSON.stringify(prior.input) !== JSON.stringify(input))) throw new Error("同じ配信回に異なる指示が登録されています。");
    if (prior?.receipt?.saved) return prior.receipt.saved;
    const journal: Journal = prior ?? { input, folderId, startedAt: Date.now(), outputs: {} };
    const persist = () => connectStore(key, journal);
    const drive = connectDrive(folderId, token, signal);
    const sourceName = "connect-source-" + input.episodeId + "-" + input.jobId + "-" + input.sourceSha256;
    const ledgerId = "connect-" + input.jobId;
    const usage = async () => {
      const entries = (await readBudget()).entries.filter(entry => entry.episodeId === ledgerId && entry.state !== "cache");
      const counts = Object.fromEntries((["inputTokens", "audioTokens", "outputTokens", "thinkingTokens"] as const)
        .map(key => [key, !entries.length ? 0 : entries.every(entry => entry[key] !== undefined)
          ? entries.reduce((sum, entry) => sum + (entry[key] ?? 0), 0) : null]));
      return { ...counts, geminiRequestsRecorded: entries.length, estimatedApiYen: entries.every(entry => entry.estimate !== undefined)
        ? entries.reduce((sum, entry) => sum + (entry.estimate ?? 0), 0) : null };
    };
    try {
      if (!journal.receipt) {
        if (input.format === "bridge-connect-v3" && !journal.startReport?.saved) {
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
          file = await drive.downloadAudio(input.sourceDriveId, input.sourceSha256, sourceName);
        }
        if (!file || !validateAudioOutput(file) || await blobDigest(file, signal) !== input.sourceSha256) {
          throw new Error("指示に指定されたMP3・WAVと一致しません。");
        }
        const { durationSec } = await (await clipLib()).inspectClipSource(file);
        if (!Number.isFinite(durationSec) || durationSec < 1 || durationSec > 12 * 3600) throw new Error("素材の長さは1秒以上12時間以内です。");
        const settings = loadSettings();

        if (input.shorts && !journal.clips) {
          if (!settings.apiKey || await isPaidGeminiConfigured()) throw new Error("候補選定には無料利用設定のGeminiキーが必要です。");
          status("候補選定用の音声を準備しています。");
          const mp3 = await extract(file, settings, signal);
          journal.clips = (await findClips({ episodeId: ledgerId, mp3, durationSec, apiKey: settings.apiKey,
            model: settings.model, onStatus: status, signal })).slice(0, input.shorts);
          await persist();
        }
        const outputs = [...(journal.clips ?? []).map((clip, i) => ({ key: `short-${i + 1}`, clip })),
          ...(input.feature ? [{ key: "feature", clip: undefined }] : [])];
        for (const { key: role, clip } of outputs) {
          signal.throwIfAborted();
          const output = journal.outputs[role] ??= { id: await drive.reserve() };
          if (output.saved && (!clip || input.format === "bridge-connect-v2" || output.manifest)) continue;
          const started = performance.now();
          // The reserved Drive ID must be durable before any remote write.
          await persist();
          if (!output.saved && !output.body && !output.opfs) {
            if (!clip) {
              status("横長動画を生成しています。");
              const { generateLongVideo } = await import("../video/longVideo");
              const result = await generateLongVideo({ file, title: input.title, number: input.number, height: 360, signal,
                onProgress: value => status("横長動画 " + Math.floor(value * 100) + "%") });
              output.opfs = result.file.name;
            } else {
              const { prepareCaptionAudio, renderClip, detectCapability } = await clipLib();
              const { startSec, endSec } = sourceClipRange(clip, { start: 0, end: 0 }, durationSec);
              const durationMs = Math.round((endSec - startSec) * 1000);
              if (input.captions && !output.captions) {
                if (!settings.apiKey || await isPaidGeminiConfigured()) throw new Error("字幕生成には無料利用設定のGeminiキーが必要です。");
                const { wav, activity } = await prepareCaptionAudio(file, startSec, endSec, signal);
                const audio = useDirectCaptionAudio(durationMs) ? { wav } : await withDeadline(signal, 45_000,
                  deadline => uploadEpisodeAudio(settings.apiKey, wav, status, undefined, deadline, "audio/wav", ledgerId));
                const raw = await transcribeRange({ episodeId: ledgerId, apiKey: settings.apiKey, model: settings.captionModel || settings.model,
                  durationMs, audio, getWav: async () => wav, glossary: settings.prompt.glossary, onStatus: status, signal });
                output.captions = displayCues(alignCues(raw, activity, durationMs, true), [], {}, durationMs);
                await persist();
              }
              const capability = input.format === "bridge-connect-v3" ? await detectCapability() : undefined;
              if (input.format === "bridge-connect-v3" && !capability?.mp4) throw new DOMException("この端末で縦型H.264/AACを書き出せません。", "NotSupportedError");
              const logo = input.format === "bridge-connect-v3" ? await fetch(new URL("/icon-192.png", location.origin))
                .then(response => response.ok ? response.blob().then(createImageBitmap) : undefined).catch(() => undefined) : undefined;
              try {
                const video = await renderClip({ audioFile: file, startSec, endSec, hook: clip.hook, showName: settings.prompt.showName,
                  episodeNumber: input.number, accent: settings.accentColor, captionCues: output.captions, resolution: 720, signal, capability: capability ?? undefined, logo });
                output.body = video.slice(0, video.size, video.type.split(";")[0]);
                if (input.format === "bridge-connect-v3") {
                  if (output.body.type !== "video/mp4") throw new DOMException("縦型MP4の生成に失敗しました。", "NotSupportedError");
                  const startMs = Math.round(startSec * 1000), endMs = Math.round(endSec * 1000);
                  const parent = input.feature ? { episodeId: input.episodeId, title: input.title, number: input.number } : undefined;
                  output.publisher = {
                    candidateId: await candidateIdentity(file, startMs, endMs, signal),
                    versionId: await versionIdentity({ blob: output.body, parent, title: input.title, description: input.description, hashtags: [], startMs, endMs }, signal),
                    startMs, endMs,
                  };
                }
              } finally { logo?.close(); }
            }
            output.elapsedMs = Math.round(performance.now() - started);
            await persist();
          }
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
            output.manifestId ??= await drive.reserve();
            await persist();
            const parent = input.feature ? { episodeId: input.episodeId, title: input.title, number: input.number } : undefined;
            const manifest = { schemaVersion: 2, status: "pending_owner_approval", ...identity,
              video: { driveFileId: output.id }, ...(parent ? { parent } : {}), title: input.title, description: input.description,
              hashtags: [], range: { startMs: pub.startMs, endMs: pub.endMs } };
            output.manifest = await drive.save(output.manifestId, input.jobId, role + "-manifest",
              new Blob([JSON.stringify(manifest)], { type: "application/json" }), () => {}, { ...identity, studioRole: "manifest" });
            await persist();
          }
        }
        const receipt = { format: "bridge-connect-result-v2", jobId: input.jobId, episodeId: input.episodeId,
          sourceSha256: input.sourceSha256, title: input.title, description: input.description,
          generation: "complete", storage: "complete", publication: "approval-required",
          outputs: outputs.map(({ key: role }) => ({ role, ...journal.outputs[role].saved,
            productionMs: journal.outputs[role].elapsedMs, publisherManifestId: journal.outputs[role].manifest?.driveFileId })),
          elapsedMs: journal.startedAt ? Date.now() - journal.startedAt : null,
          usage: await usage(),
          completedAt: new Date().toISOString() };
        journal.receipt = { id: await drive.reserve(), body: new Blob([JSON.stringify(receipt)], { type: "application/json" }) };
        await persist();
      }
      journal.receipt.saved = await drive.save(journal.receipt.id, input.jobId, "result", journal.receipt.body, () => {});
      await persist();
      if (input.sourceDriveId) await navigator.storage.getDirectory().then(dir => dir.removeEntry(sourceName)).catch(() => {});
      return journal.receipt.saved;
    } catch (error) {
      if (input.format === "bridge-connect-v3" && !signal.aborted &&
          !(error instanceof DriveSaveError && [401, 403, 429].includes(error.status))) {
        // Failure reporting is best-effort and never replaces the resumable local journal.
        const reason = error instanceof DriveSaveError ? "drive-http-" + error.status
          : error instanceof DOMException ? error.name : "production-error";
        await withDeadline(signal, 8_000, async deadline => {
          const reporter = connectDrive(folderId, token, deadline);
          const body = new Blob([JSON.stringify({ format: "bridge-connect-status-v3", jobId: input.jobId,
            episodeId: input.episodeId, status: "failed", reason, observedAt: new Date().toISOString(),
            elapsedMs: journal.startedAt ? Date.now() - journal.startedAt : null, usage: await usage(),
            saved: Object.entries(journal.outputs).filter(([, output]) => output.saved).map(([role]) => role),
            publication: "approval-required" })], { type: "application/json" });
          await reporter.save(await reporter.reserve(), input.jobId, "failure-" + Date.now(), body, () => {});
        }).catch(() => {});
      }
      throw error;
    }
  });
}
