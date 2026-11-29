import { findClips } from "../editorial/analysis";
import { transcribeRange, uploadEpisodeAudio, useDirectCaptionAudio } from "../../lib/gemini";
import { alignCues } from "../../lib/video/captionAlignment";
import { displayCues } from "../../lib/video/speakers";
import { sourceClipRange } from "../shorts/checkpoint";
import { loadSettings } from "../../lib/settings";
import { withDeadline } from "../../lib/deadline";
import { readBudget } from "../budget/store";
import { isPaidGeminiConfigured } from "../../adapters/geminiObservability";
import { blobDigest } from "../../lib/driveSave";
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

export async function runInstruction(input: Instruction, file: File, folderId: string, token: string, signal: AbortSignal, status: (value: string) => void) {
  if (input.executorId !== await executorId()) throw new Error("この端末に割り当てられた指示ではありません。");
  return singleExecutor("episode:" + input.episodeId, async () => {
    const key = "episode:" + input.episodeId;
    const prior = await connectStore<Journal>(key);
    if (prior && (prior.folderId !== folderId || JSON.stringify(prior.input) !== JSON.stringify(input))) throw new Error("同じ配信回に異なる指示が登録されています。");
    if (prior?.receipt?.saved) return prior.receipt.saved;
    const journal: Journal = prior ?? { input, folderId, outputs: {} };
    const persist = () => connectStore(key, journal);
    const drive = connectDrive(folderId, token, signal);
    if (!journal.receipt) {
      if (!validateAudioOutput(file) || await blobDigest(file, signal) !== input.sourceSha256) {
        throw new Error("指示に指定されたMP3・WAVと一致しません。");
      }
      const { durationSec } = await (await clipLib()).inspectClipSource(file);
      if (!Number.isFinite(durationSec) || durationSec < 1 || durationSec > 12 * 3600) throw new Error("素材の長さは1秒以上12時間以内です。");
      const settings = loadSettings();
      const ledgerId = "connect-" + input.jobId;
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
        if (output.saved) continue;
        // The reserved Drive ID must be durable before any remote write.
        await persist();
        if (!output.body && !output.opfs) {
          if (!clip) {
            status("横長動画を生成しています。");
            const { generateLongVideo } = await import("../video/longVideo");
            const result = await generateLongVideo({ file, title: input.title, number: input.number, height: 360, signal,
              onProgress: value => status("横長動画 " + Math.floor(value * 100) + "%") });
            output.opfs = result.file.name;
          } else {
            const { prepareCaptionAudio, renderClip } = await clipLib();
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
            const video = await renderClip({ audioFile: file, startSec, endSec, hook: clip.hook, showName: settings.prompt.showName,
              episodeNumber: input.number, accent: settings.accentColor, captionCues: output.captions, resolution: 720, signal });
            output.body = video.slice(0, video.size, video.type.split(";")[0]);
          }
          await persist();
        }
        status(role + " 生成済み。Driveへ保存します。");
        const root = output.opfs ? await navigator.storage.getDirectory() : undefined;
        const body = output.body ?? await (await root!.getFileHandle(output.opfs!)).getFile();
        output.saved = await drive.save(output.id, input.jobId, role,
          body.type ? body : body.slice(0, body.size, "video/mp4"), value => status(role + " 保存 " + Math.floor(value * 100) + "%"));
        delete output.body;
        delete output.captions;
        const opfs = output.opfs;
        delete output.opfs;
        await persist();
        if (opfs) await root?.removeEntry(opfs).catch(() => {});
      }
      const ledger = await readBudget();
      const entries = ledger.entries.filter(entry => entry.episodeId === ledgerId && entry.state !== "cache");
      const receipt = { format: "bridge-connect-result-v2", jobId: input.jobId, episodeId: input.episodeId,
        sourceSha256: input.sourceSha256, title: input.title, description: input.description,
        generation: "complete", storage: "complete", publication: "approval-required",
        outputs: outputs.map(({ key: role }) => ({ role, ...journal.outputs[role].saved })),
        usage: { geminiRequestsRecorded: entries.length, estimatedApiYen: entries.every(entry => entry.estimate !== undefined)
          ? entries.reduce((sum, entry) => sum + (entry.estimate ?? 0), 0) : null },
        completedAt: new Date().toISOString() };
      journal.receipt = { id: await drive.reserve(), body: new Blob([JSON.stringify(receipt)], { type: "application/json" }) };
      await persist();
    }
    journal.receipt.saved = await drive.save(journal.receipt.id, input.jobId, "result", journal.receipt.body, () => {});
    await persist();
    return journal.receipt.saved;
  });
}
