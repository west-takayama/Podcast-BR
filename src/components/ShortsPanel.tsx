import { shortHeight, type ShortResolution } from "../lib/video/profiles";
import EpisodeInfo, { useFeature } from "../modules/video/EpisodeInfo";
import { getFeature } from "../modules/video/store";
import { legacyParentEnding, parentEnding, parentOf, qualityClips, withParentTitle } from "../modules/video/feature";
import { originalKey, readEarlyStages, readProductionCheckpoint, savePreparedAudio, saveProductionCheckpoint, saveSentAudio, type PreparedAudio, type ProductionSession } from "../core/productionSession";
import { findClips, generateEpisodeCopy, type EpisodeAnalysis } from "../modules/editorial/analysis";
import EpisodeText from "./EpisodeText";
import TranscriptSection from "./TranscriptSection";
import { unverified } from "../lib/grounding";
import { emptyFacts, type EpisodeFacts } from "../lib/prompt";
import { ScreenWakeLock } from "../lib/wakeLock";
import { captionRangeKey, sourceClipRange, type ShortVideo } from "../modules/shorts/checkpoint";
import { snapClips } from "../modules/shorts/boundaries";
import { checkGeminiBudget, recordGeminiCache } from "../adapters/geminiObservability";
import type { SplitCaptionDraft } from "../lib/captionResponse";
import DriveSavePanel from "./DriveSavePanel";
import { readEpisodeDraft, saveEpisodeDraft } from "../lib/video/episodeCaptionCache";
import { archivedCaptionCues } from "../lib/video/archivedCaptions";
import PostIssues from "./PostIssues";
import { settleStarts, withinClip } from "../lib/video/captionStarts";
import CaptionPreview from "./CaptionPreview";
import SpeakerAssignments from "./SpeakerAssignments";
import { alignCues, formatCueTime, type CaptionCue, type SpeechSpan } from "../lib/video/captionAlignment";
import { addSpeaker, displayCues, swapSpeakerNames, type Speaker } from "../lib/video/speakers";
import CopyButton from "./CopyButton";
import { getEpisode, listEpisodes, saveEpisode, updateEpisode } from "../lib/history";
import { withDeadline } from "../lib/deadline";
import { measureStage } from "../lib/timing";
import { ShortsAudioCache } from "../lib/shortsCache";
import ClipDetails from "./ClipDetails";
import { useEffect, useRef, useState } from "react";
import { noteError } from "../lib/errorLog";
import {
  type EpisodeMeta,
  type UploadedAudio,
  type TranscriptSegment,
  AudioUnavailableError,
  isAudioUsable,
  transcribeRange,
  useDirectCaptionAudio,
  uploadEpisodeAudio,
  generateTranscript,
  transcriptStopsAt,
  snapChapters,
  type Clip,
} from "../lib/gemini";
import type { Settings } from "../lib/settings";
import type { ClipCapability, CoverCandidate } from "../lib/video/clip";

// エンコーダは重いので、このページを開いてから取りに行く
const loadClipLib = () => import("../lib/video/clip");

interface Props {
  production?: ProductionSession;
  /** 同じ制作を「作成」と「ショート」の2画面に分けて見せる。履歴から開いたときは指定しない。 */
  view?: "create" | "shorts";
  onView?: (view: "create" | "shorts") => void;
  /** 今回の出演者。前回の値を初期値にする。 */
  cast?: string;
  onCastChange?: (cast: string) => void;
  onProductionFile?: (file: File) => { session: ProductionSession; saved: Promise<void> };
  settings: Settings;
  previousTitles: string[];
  onModelChanged: (model: string) => void;
  existing?: {
    file: File;
    clips: Clip[];
    durationSec: number;
    episodeId?: string;
    featureEpisodeId?: string;
    sourceRevision?: string;
    hasVideo: boolean;
    transcript?: TranscriptSegment[] | null;
    uploaded?: UploadedAudio | null;
    onClipsFound?: (clips: Clip[]) => void;
  };
}

type Phase = "idle" | "extracting" | "finding" | "ready" | "captioning" | "rendering";

interface Nudge {
  start: number;
  end: number;
}

type Result = ShortVideo & { url: string };

interface BatchProgress {
  position: number;
  total: number;
  clipIndex: number;
  cancelling: boolean;
}

/** 表紙。フィードで最初に目に入る1枚なので、動画とは別に選んで書き出す。 */
interface Cover {
  atSec: number;
  blob: Blob;
  url: string;
}

const ZERO: Nudge = { start: 0, end: 0 };

const fmt = (sec: number) =>
  `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

const metaOf = (copy: Partial<EpisodeMeta>, analysis?: Partial<EpisodeAnalysis>): EpisodeMeta => ({
  titles: [], description: "", showNotes: "", chapters: [], hashtags: [], transcriptSummary: analysis?.summary ?? "", keywords: [], ...copy });

/**
 * 素材を1つ選ぶと、会話を分析して、タイトル・概要欄とショートの候補を作る。
 *
 * AI に送るのは音声だけ。映像は端末内で切り出し、どこにも送らない。
 */
export default function ShortsPanel({ settings, previousTitles, onModelChanged, existing, production, onProductionFile, view, onView, cast = "", onCastChange }: Props) {
  const creating = !existing && view === "create";
  const making = !!existing || view === "shorts";
  const [phase, setPhase] = useState<Phase>(existing ? "ready" : "idle");
  const [status, setStatus] = useState("");
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  /** 映像がこの端末で復号できない動画。音声と字幕だけで作ることになる。 */
  const [videoUnusable, setVideoUnusable] = useState(false);
  const [hasVideo, setHasVideo] = useState(existing?.hasVideo ?? false);
  const [background, setBackground] = useState<File | null>(null);
  const [meta, setMeta] = useState<EpisodeMeta | null>(null);
  const [chosenTitle, setChosenTitle] = useState("");
  const [chapterNote, setChapterNote] = useState("");
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState("");
  const copyRef = useRef<AbortController | null>(null);
  const [transcript, setTranscript] = useState<TranscriptSegment[] | null>(null);
  const [transcriptStatus, setTranscriptStatus] = useState("");
  const transcriptRef = useRef<AbortController | null>(null);
  const analysisRef = useRef<(EpisodeAnalysis & { file: File }) | null>(null);
  const [sessionId, setSessionId] = useState<string>();
  const [checkpointError, setCheckpointError] = useState(false);
  const [resuming, setResuming] = useState(false);
  const sourceSaved = useRef(Promise.resolve());
  const checkpointWrites = useRef(Promise.resolve());
  const [fileInfo, setFileInfo] = useState(existing?.file.name ?? "");
  const [clips, setClips] = useState<Clip[]>(existing?.clips ?? []);
  const [selected, setSelected] = useState(0);
  const [checked, setChecked] = useState<number[]>([]);
  const [batch, setBatch] = useState<BatchProgress | null>(null);
  const [batchSummary, setBatchSummary] = useState("");
  const [failures, setFailures] = useState<Partial<Record<number, string>>>({});
  // 候補ごとに、範囲・字幕・書き出した動画をそれぞれ持つ。
  // まとめて書き出すときに1本ずつの状態が要るため。
  const [nudges, setNudges] = useState<Record<number, Nudge>>({});
  const [captions, setCaptions] = useState<Record<number, CaptionCue[]>>({});
  const [speakers, setSpeakers] = useState<Speaker[]>([]);
  const [speakerLinks, setSpeakerLinks] = useState<Record<number, Record<string, string>>>({});
  const captionActivity = useRef(new Map<string, SpeechSpan[]>());
  const anonymousId = useRef(crypto.randomUUID());
  const newEpisodeId = useRef<string>();
  const feature = useFeature(existing ? existing.featureEpisodeId ?? existing.episodeId ?? anonymousId.current : sessionId ?? newEpisodeId.current);
  const splitDrafts = useRef(new Map<string, SplitCaptionDraft>());
  const captionOrigins = useRef(new Map<number, string>());
  const sourceRevisionRef = useRef<string>();
  const rangeDrafts = useRef(new Map<string, CaptionCue[]>());
  const [results, setResults] = useState<Record<number, Result>>({});
  const [frames, setFrames] = useState<Record<number, CoverCandidate[]>>({});
  const [covers, setCovers] = useState<Record<number, Cover>>({});
  const [withCaptions, setWithCaptions] = useState(!existing || !!settings.apiKey || !!existing.transcript?.length);
  const [resolution, setResolution] = useState<ShortResolution>("sns");
  const [cap, setCap] = useState<ClipCapability | null | undefined>(undefined);
  const [shareStatus, setShareStatus] = useState("");
  
  const fileRef = useRef<File | null>(existing?.file ?? null);
  const sourceAudioRef = useRef<PreparedAudio | null>(null);
  /** 送った音声。キーを替えると使えないので、一緒に覚える。 */
  const sentRef = useRef<{ audio: UploadedAudio; apiKey: string } | null>(null);
  const rangeCacheRef = useRef(new ShortsAudioCache(4));
  const workerRef = useRef<Worker | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // 片付けのために、いま生きている URL を持っておく
  const urlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const analysis = analysisRef.current;
    const original = production?.original;
    if (!sessionId || production?.id !== sessionId || !original || analysis?.file !== original.file || clips !== analysis.clips) return;
    const { facts, topics, summary, pauses, durationSec } = analysis;
    const checkpoint = {
      revision: original.id,
      analysis: { facts, topics, summary, pauses, clips, durationSec, copy: meta ?? undefined },
      shorts: {
        nudges, captions, ranges: [...rangeDrafts.current], speakers, speakerLinks, withCaptions, resolution,
        videos: Object.fromEntries(Object.entries(results).map(([i, { url: _url, ...result }]) => [i, result])),
      },
    };
    checkpointWrites.current = checkpointWrites.current
      .then(() => saveProductionCheckpoint(sessionId, checkpoint))
      .then(() => setCheckpointError(false), () => setCheckpointError(true));
  }, [production?.id, production?.original, sessionId, clips, meta, nudges, captions, speakers, speakerLinks, withCaptions, resolution, results]);

  useEffect(() => {
    let active = true;
    setCap(undefined);
    loadClipLib()
      .then((m) => m.detectCapability(resolution))
      .then(value => { if (active) setCap(value); })
      .catch(() => { if (active) setCap(null); });
    return () => { active = false; };
  }, [resolution]);

  useEffect(() => {
    const urls = urlsRef.current;
    return () => {
      workerRef.current?.terminate();
      abortRef.current?.abort();
      copyRef.current?.abort();
      transcriptRef.current?.abort();
      for (const u of urls) URL.revokeObjectURL(u);
    };
  }, []);

  const nudgeOf = (i: number) => nudges[i] ?? ZERO;

  const sourceDuration = () => existing?.durationSec ?? sourceAudioRef.current?.durationSec ?? analysisRef.current?.durationSec;

  const rangeOf = (i: number) => {
    const c = clips[i];
    if (!c) return { startSec: 0, endSec: 0 };
    return sourceClipRange(c, nudgeOf(i), sourceDuration());
  };

  /** その候補の書き出し済み動画を捨てる。範囲や字幕を変えたら作り直しになるため。 */
  const dropResult = (i: number) =>
    setResults((prev) => {
      const r = prev[i];
      if (!r) return prev;
      URL.revokeObjectURL(r.url);
      urlsRef.current.delete(r.url);
      const next = { ...prev };
      delete next[i];
      return next;
    });

  /** 範囲が変わると表紙の候補も別物になる。 */
  const dropCover = (i: number) => {
    setFrames((prev) => {
      if (!prev[i]) return prev;
      const next = { ...prev };
      delete next[i];
      return next;
    });
    setCovers((prev) => {
      const c = prev[i];
      if (!c) return prev;
      URL.revokeObjectURL(c.url);
      urlsRef.current.delete(c.url);
      const next = { ...prev };
      delete next[i];
      return next;
    });
  };

  /** 範囲を動かす。切り出して聴かせる音声そのものが変わるので、字幕も作り直す。 */
  const nudge = (i: number, key: keyof Nudge, delta: number) => {
    setNudges((prev) => {
      const n = prev[i] ?? ZERO;
      return { ...prev, [i]: { ...n, [key]: n[key] + delta } };
    });
    setCaptions((prev) => {
      const next = { ...prev };
      delete next[i];
      return next;
    });
    setSpeakerLinks(prev => ({ ...prev, [i]: {} }));
    dropResult(i);
    dropCover(i);
  };

  /** 動画から AI に聴かせる用の音声だけを取り出す(無音カットはしない)。 */
  const extractAudio = (file: File, signal: AbortSignal): Promise<PreparedAudio> =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL("../lib/encoder.worker.ts", import.meta.url), {
        type: "module",
      });
      workerRef.current = worker;
      const cleanup = () => {
        signal.removeEventListener("abort", abort);
        worker.terminate();
        if (workerRef.current === worker) workerRef.current = null;
      };
      const abort = () => {
        cleanup();
        reject(new DOMException("中止しました", "AbortError"));
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      worker.onmessage = (e) => {
        const msg = e.data;
        if (msg.type === "progress") setProgress(msg.fraction ?? 0);
        else if (msg.type === "done") {
          cleanup();
          resolve({ mp3: msg.aiMp3, durationSec: msg.durationSec ?? 0, pauses: msg.pauses ?? [], levels: msg.levels });
        } else if (msg.type === "error") {
          cleanup();
          reject(new Error(msg.message));
        }
      };
      worker.onerror = () => {
        cleanup();
        reject(new Error("素材から音声を読み取れませんでした"));
      };
      worker.postMessage({ file, purpose: "ai" });
    });

  const clearCopy = () => {
    copyRef.current?.abort();
    copyRef.current = null;
    transcriptRef.current?.abort();
    transcriptRef.current = null;
    analysisRef.current = null;
    setMeta(null);
    setChosenTitle("");
    setChapterNote("");
    setCopyBusy(false);
    setCopyError("");
    setTranscript(null);
    setTranscriptStatus("");
  };

  const factsOf = (analysis: EpisodeAnalysis): EpisodeFacts => ({ ...emptyFacts, facts: analysis.facts, topics: analysis.topics ?? [], summary: analysis.summary ?? "" });

  /** 途中の成果を端末に控える。控えられなくても、画面が開いている間は続けられる。 */
  const keepStage = (write: (id: string, revision: string) => Promise<unknown>) => {
    const id = newEpisodeId.current, revision = sourceRevisionRef.current;
    if (existing || !id || !revision) return;
    checkpointWrites.current = checkpointWrites.current.then(() => write(id, revision)).then(() => {}, () => {});
  };

  const prepareSource = async (file: File, signal: AbortSignal) => {
    if (sourceAudioRef.current) return sourceAudioRef.current;
    const prepared = await measureStage("conversion", () => extractAudio(file, signal));
    signal.throwIfAborted();
    sourceAudioRef.current = prepared;
    keepStage((id, revision) => savePreparedAudio(id, revision, prepared));
    return prepared;
  };

  const usableSent = () => sentRef.current?.apiKey === settings.apiKey && isAudioUsable(sentRef.current.audio) ? sentRef.current.audio : undefined;

  /** 音声を送る。送り終えた時点で控えるので、そのあと切れても送り直さない。 */
  const sendSource = async (file: File, signal: AbortSignal, onStatus: (text: string) => void, onProgress?: (fraction: number) => void) => {
    const usable = usableSent();
    if (usable) return usable;
    const { mp3 } = await prepareSource(file, signal);
    const { apiKey } = settings;
    const keep = (audio: UploadedAudio) => {
      if (fileRef.current !== file) return;
      sentRef.current = { audio, apiKey };
      keepStage((id, revision) => saveSentAudio(id, revision, audio));
    };
    const audio = await uploadEpisodeAudio(apiKey, mp3, onStatus, onProgress, signal, undefined, existing?.episodeId ?? newEpisodeId.current,
      { sent: sentRef.current?.apiKey === apiKey ? sentRef.current.audio : undefined, onSent: keep });
    keep(audio);
    if (analysisRef.current?.file === file) analysisRef.current.audio = audio;
    if (existing?.episodeId) void updateEpisode(existing.episodeId, { uploaded: audio }).catch(() => {});
    return audio;
  };

  /** 送った音声が Gemini 側から消えていたら、端末の音声から一度だけ送り直す。 */
  const withSentAudio = async <T,>(file: File, signal: AbortSignal, onStatus: (text: string) => void,
    run: (audio: UploadedAudio) => Promise<T>, onProgress?: (fraction: number) => void) => {
    try { return await run(await sendSource(file, signal, onStatus, onProgress)); } catch (error) {
      if (!(error instanceof AudioUnavailableError)) throw error;
      sentRef.current = null;
      onStatus("送った音声が使えなくなっていました。送り直しています…");
      return run(await sendSource(file, signal, onStatus, onProgress));
    }
  };

  /** タイトル・概要欄を作る。分析で確かめた事実だけを使うので、通常は音声を送らない。 */
  const makeCopy = async (model = settings.model) => {
    const analysis = analysisRef.current;
    if (!analysis || copyRef.current) return;
    const controller = new AbortController();
    copyRef.current = controller;
    setCopyBusy(true);
    setCopyError("");
    try {
      const recent = await listEpisodes().then(rows => rows.filter(row => row.id !== newEpisodeId.current).slice(0, 8).map(row => row.chosenTitle || row.meta.titles[0]).filter(Boolean)).catch(() => previousTitles);
      controller.signal.throwIfAborted();
      const id = newEpisodeId.current ?? crypto.randomUUID();
      await checkGeminiBudget("spotify", model, !analysis.facts.length);
      const write = (audio?: UploadedAudio) => generateEpisodeCopy({
        episodeId: id, apiKey: settings.apiKey, model, episode: factsOf(analysis), audio, config: settings.prompt,
        previousTitles: recent, cast, onModelChanged, signal: controller.signal,
      });
      const copy = analysis.facts.length ? await write() : await withSentAudio(analysis.file, controller.signal, () => {}, write);
      controller.signal.throwIfAborted();
      // AI の時刻は数秒から十数秒ずれる。端末で測った実際の間に寄せる
      const snap = snapChapters(analysis.topics ?? [], analysis.pauses ?? []);
      const next = metaOf({ ...copy, chapters: snap.chapters, clips: analysis.clips }, analysis);
      await sourceSaved.current;
      controller.signal.throwIfAborted();
      const row = await getEpisode(id).catch(() => undefined);
      // 作り直しで、あとから足した文字起こしや楽曲案を消さない
      await (row ? updateEpisode(id, { meta: next, chosenTitle: next.titles[0], uploaded: analysis.audio }) : saveEpisode({
        id, createdAt: Date.now(), fileName: analysis.file.name, durationSec: analysis.durationSec, removedSec: 0, chosenTitle: next.titles[0],
        audio: analysis.file, originalAudio: true, sourceRevision: sourceRevisionRef.current, uploaded: analysis.audio, pauses: analysis.pauses,
        cast: cast.trim() || undefined, meta: next,
      }, newEpisodeId.current ? originalKey(id) : undefined)).catch(() => {
        if (!controller.signal.aborted) setCopyError("文章を表示しました。履歴に保存できなかったため、コピーして控えてください。");
      });
      if (!controller.signal.aborted) {
        newEpisodeId.current = id;
        for (const [range, cues] of rangeDrafts.current) saveEpisodeDraft(id, sourceRevisionRef.current ?? id, range, cues);
        setMeta(next);
        setChosenTitle(next.titles[0]);
        setChapterNote(snap.movedCount ? `${snap.movedCount}件の時刻を、実際の話の切り替わりに合わせました。` : "");
      }
    } catch (e) {
      if (!controller.signal.aborted) setCopyError(noteError("タイトル・概要欄", e, settings.model));
    } finally {
      if (copyRef.current === controller) {
        copyRef.current = null;
        setCopyBusy(false);
      }
    }
  };

  const editMeta = (patch: Partial<EpisodeMeta>) => {
    if (!meta) return;
    setMeta({ ...meta, ...patch });
    if (patch.chapters) setChapterNote("");
    if (newEpisodeId.current) void updateEpisode(newEpisodeId.current, row => ({ meta: { ...row.meta, ...patch } }));
  };

  const makeTranscript = async () => {
    const analysis = analysisRef.current, id = newEpisodeId.current;
    if (!analysis || transcriptRef.current) return;
    const controller = new AbortController();
    transcriptRef.current = controller;
    setCopyError("");
    setTranscriptStatus("準備中…");
    try {
      const keep = async (segments: TranscriptSegment[]) => {
        if (id) await updateEpisode(id, { transcript: segments });
        if (transcriptRef.current === controller) setTranscript(segments);
      };
      const resume = transcriptStopsAt(transcript, analysis.durationSec) === null ? undefined : transcript!;
      let partial = resume;
      const segments = await withSentAudio(analysis.file, controller.signal, setTranscriptStatus, audio => generateTranscript({
        episodeId: id, apiKey: settings.apiKey, model: settings.model, audio, resume: partial,
        speakers: cast.trim() || settings.prompt.speakers, onStatus: setTranscriptStatus, onModelChanged, signal: controller.signal,
        onPartial: segments => { partial = segments; return keep(segments); },
      }));
      controller.signal.throwIfAborted();
      if (segments === resume) throw new Error("続きの会話を聞き取れませんでした。録音の残りが無音や音楽だけの場合は、このままで問題ありません。");
      await keep(segments);
    } catch (e) {
      if (!controller.signal.aborted) setCopyError(noteError("文字起こし", e, settings.model));
    } finally {
      if (transcriptRef.current === controller) { transcriptRef.current = null; setTranscriptStatus(""); }
    }
  };

  const handleFile = async (file: File, saved: Partial<Awaited<ReturnType<typeof readEarlyStages>>> = {}) => {
    const registered = onProductionFile?.(file);
    sourceSaved.current = registered?.saved ?? Promise.resolve();
    if (!settings.apiKey) {
      setError("先に設定画面で Gemini API キーを入力してください");
      return;
    }
    abortRef.current?.abort();
    workerRef.current?.terminate();
    clearCopy();
    setBackground(null);
    setHasVideo(false);
    fileRef.current = file;
    sourceAudioRef.current = saved.prepared ?? null;
    sentRef.current = saved.sent ? { audio: saved.sent, apiKey: settings.apiKey } : null;
    rangeCacheRef.current.clear();
    setClips([]);
    setSelected(0);
    setChecked([]);
    setFailures({});
    setBatchSummary("");
    setShareStatus("");
    setNudges({});
    setCaptions({});
    setSpeakers([]);
    setSpeakerLinks({});
    captionActivity.current.clear();
    rangeDrafts.current.clear();
    splitDrafts.current.clear();
    newEpisodeId.current = registered?.session.id;
    sourceRevisionRef.current = registered?.session.original?.id;
    captionOrigins.current.clear();
    setSessionId(registered?.session.id);
    for (const u of urlsRef.current) URL.revokeObjectURL(u);
    urlsRef.current.clear();
    setResults({});
    setFrames({});
    setCovers({});
    setError("");
    setFileInfo(`${file.name}(${(file.size / 1024 / 1024).toFixed(0)} MB)`);
    setPhase("extracting");
    setStatus("素材の音声を準備しています…");
    setProgress(0);
    setVideoUnusable(false);

    await findCandidates();
  };

  const resumeProduction = async () => {
    const original = production?.original;
    if (!production || !original || resuming) return;
    setResuming(true);
    try {
      const checkpoint = await readProductionCheckpoint(production.id, original.id);
      const analysis = checkpoint?.analysis;
      const early = await readEarlyStages(production.id, original.id).catch(() => ({ prepared: undefined, sent: undefined }));
      if (!analysis) {
        // 変換と送信まで済んでいれば、そこから続ける
        if (settings.apiKey) await handleFile(original.file, early);
        else setError("候補生成には設定でGemini APIキーを登録してください。");
        return;
      }
      const { inspectVideo } = await loadClipLib();
      const { hasVideo: video, decodable } = await inspectVideo(original.file);
      setHasVideo(decodable);
      setVideoUnusable(video && !decodable);
      fileRef.current = original.file;
      analysisRef.current = { ...analysis, file: original.file };
      sourceAudioRef.current = early.prepared ?? null;
      const sent = early.sent ?? analysis.audio;
      sentRef.current = sent ? { audio: sent, apiKey: settings.apiKey } : null;
      newEpisodeId.current = production.id;
      sourceRevisionRef.current = original.id;
      captionOrigins.current.clear();
      setSessionId(production.id);
      setFileInfo(original.file.name);
      setClips(analysis.clips);
      setChecked(analysis.clips.flatMap((clip, index) => qualityClips([clip]).length ? [index] : []));
      setMeta(analysis.copy ? metaOf(analysis.copy, analysis) : null);
      const row = await getEpisode(production.id).catch(() => undefined);
      setChosenTitle(row?.chosenTitle ?? analysis.copy?.titles[0] ?? "");
      setTranscript(row?.transcript ?? null);
      if (row?.cast) onCastChange?.(row.cast);
      setError("");
      if (checkpoint.shorts) {
        const saved = checkpoint.shorts;
        setNudges(saved.nudges);
        setCaptions(saved.captions);
        setSpeakers(saved.speakers);
        setSpeakerLinks(saved.speakerLinks);
        setWithCaptions(saved.withCaptions);
        setResolution(saved.resolution);
        rangeDrafts.current = new Map(saved.ranges);
        for (const [range, cues] of saved.ranges) saveEpisodeDraft(production.id, original.id, range, cues);
        setResults(Object.fromEntries(Object.entries(saved.videos).map(([i, result]) => {
          const url = URL.createObjectURL(result.blob);
          urlsRef.current.add(url);
          return [i, { ...result, url }];
        })));
      }
      recordGeminiCache("analysis", production.id);
      if (analysis.copy) recordGeminiCache("spotify", production.id);
      // 文章だけがまだなら、続けて作る
      else if (settings.apiKey) void makeCopy();
      setPhase("ready");
    } catch {
      setError("端末に保存した制作を再開できませんでした。原音を選び直せます。");
    } finally {
      setResuming(false);
    }
  };

  const findCandidates = async () => {
    const file = fileRef.current;
    if (!file) return;
    setError("");
    setPhase(sourceAudioRef.current ? "finding" : "extracting");
    setStatus(sourceAudioRef.current ? "候補の抽出を再開しています…" : "素材の音声を準備しています…");
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      // 映像がこの端末で復号できるかを**先に**見る。
      // 出来ないと分かるのが書き出しの瞬間だと、AI の呼び出し(無料枠)も
      // 範囲の調整も全部やり直しになる。ここで一言出しておけば選び直せる
      const { inspectVideo } = await loadClipLib();
      const { hasVideo: video, decodable } = await inspectVideo(file);
      controller.signal.throwIfAborted();
      setHasVideo(decodable);
      setVideoUnusable(video && !decodable);

      const episodeId = existing?.episodeId ?? newEpisodeId.current;
      await checkGeminiBudget("analysis", settings.model, true);
      if (existing && !sentRef.current && isAudioUsable(existing.uploaded)) sentRef.current = { audio: existing.uploaded!, apiKey: settings.apiKey };
      if (!usableSent()) await prepareSource(file, controller.signal);
      controller.signal.throwIfAborted();
      const durationSec = sourceDuration() ?? 0;
      setPhase("finding");
      setProgress(0);
      let episode = emptyFacts;
      let model = settings.model;
      const picked = await withSentAudio(file, controller.signal, setStatus, audio => findClips({
        episodeId,
        audio,
        apiKey: settings.apiKey,
        model: settings.model,
        durationSec,
        onStatus: setStatus,
        onEpisode: existing ? undefined : value => { episode = value; },
        onModelChanged: value => { model = value; onModelChanged(value); },
        signal: controller.signal,
      }), setProgress);
      controller.signal.throwIfAborted();
      const found = snapClips(picked, sourceAudioRef.current?.levels, durationSec);
      analysisRef.current = { file, audio: sentRef.current?.audio, ...episode, pauses: sourceAudioRef.current?.pauses, clips: found, durationSec };
      setClips(found);
      existing?.onClipsFound?.(found);
      setChecked(found.flatMap((clip, index) => qualityClips([clip]).length ? [index] : []));
      setPhase("ready");
      setStatus("");
      if (!existing) void makeCopy(model);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setError(noteError("ショート", e, settings.model));
      setPhase(clips.length > 0 ? "ready" : "idle");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const historyCaptionPlan = async (startSec: number, endSec: number, signal: AbortSignal) => {
    const id = existing?.episodeId;
    const row = id ? await getEpisode(id) : undefined;
    signal.throwIfAborted();
    if (row && row.sourceRevision !== existing?.sourceRevision) {
      throw new Error("履歴の素材が更新されました。履歴を開き直してからお試しください。");
    }
    const transcript = row ? row.transcript : existing?.transcript;
    const archived = archivedCaptionCues(transcript, startSec, endSec, sourceDuration() ?? endSec);
    const origin = archived
      ? JSON.stringify(["full", row?.transcriptRevision ?? archived])
      : "range";
    return { archived, origin };
  };

  /** Full transcripts and range captions are separate; cache hits cannot override history. */
  const buildCaptions = async (i: number, signal: AbortSignal, report: (text: string) => void = setStatus, audioRead: () => void = () => {}): Promise<CaptionCue[]> => {
    const file = fileRef.current!;
    const { startSec, endSec } = rangeOf(i);
    const durationMs = Math.round((endSec - startSec) * 1000);
    const rangeKey = captionRangeKey(startSec, endSec);
    const { archived, origin } = existing ? await historyCaptionPlan(startSec, endSec, signal) : { archived: null, origin: "range" };
    const draft = captions[i];
    if (draft && (!existing || captionOrigins.current.get(i) === origin)) {
      recordGeminiCache("captions", existing?.episodeId ?? newEpisodeId.current);
      return draft;
    }
    const commit = (cues: CaptionCue[]) => {
      signal.throwIfAborted();
      if (fileRef.current !== file) throw new DOMException("Source changed", "AbortError");
      const previous = captionOrigins.current.get(i);
      if (previous && previous !== origin) {
        setSpeakerLinks(links => ({ ...links, [i]: {} }));
        dropResult(i);
      }
      captionOrigins.current.set(i, origin);
      setCaptions(prev => ({ ...prev, [i]: cues }));
      return cues;
    };
    const verifyHistory = async () => {
      if (!existing) return;
      const latest = await historyCaptionPlan(startSec, endSec, signal);
      if (latest.origin !== origin) throw new Error("履歴の字幕が更新されました。もう一度お試しください。");
    };
    if (archived) {
      recordGeminiCache("captions", existing?.episodeId ?? newEpisodeId.current);
      const { captionActivityForRange } = await loadClipLib();
      report("保存済み字幕を音声に合わせています…");
      const activity = await measureStage("caption-audio-decode", () => captionActivityForRange(file, archived.fromSec, archived.toSec, signal));
      signal.throwIfAborted();
      const shift = Math.round((archived.fromSec - startSec) * 1000);
      const heard = activity.map(run => ({ startMs: run.startMs + shift, endMs: run.endMs + shift }));
      const aligned = await measureStage("caption-alignment", async () => alignCues(settleStarts(archived.cues, heard, durationMs), withinClip(heard, durationMs), durationMs));
      await verifyHistory();
      return commit(aligned);
    }
    const episodeId = existing?.episodeId ?? newEpisodeId.current;
    const sourceId = existing?.sourceRevision ?? sourceRevisionRef.current ?? episodeId;
    const cached = rangeDrafts.current.get(rangeKey)
      ?? (episodeId && sourceId ? readEpisodeDraft(episodeId, sourceId, rangeKey) : undefined);
    if (cached) {
      recordGeminiCache("captions", existing?.episodeId ?? newEpisodeId.current);
      return commit(cached);
    }
    if (existing?.episodeId && existing.sourceRevision) {
      const saved = await readProductionCheckpoint(existing.episodeId, existing.sourceRevision).catch(() => undefined);
      signal.throwIfAborted();
      const cues = saved?.shorts?.ranges.find(([key]) => key === rangeKey)?.[1];
      if (cues) {
        await verifyHistory();
        recordGeminiCache("captions", existing?.episodeId ?? newEpisodeId.current);
        saveEpisodeDraft(existing.episodeId, existing.sourceRevision, rangeKey, cues);
        return commit(cues);
      }
    }
    if (!settings.apiKey) throw new Error("保存済みの字幕が区間全体にありません。Gemini APIキーを設定するか、字幕をオフにしてください。");
    report("この区間の音声を取り出しています…");
    const { prepareCaptionAudio } = await loadClipLib();
    await verifyHistory();
    const extract = async () => {
      const prepared = await measureStage("caption-conversion", () => prepareCaptionAudio(file, startSec, endSec, signal));
      signal.throwIfAborted();
      captionActivity.current.set(rangeKey, prepared.activity);
      if (captionActivity.current.size > 4) {
        const oldest = captionActivity.current.keys().next().value;
        if (oldest !== undefined) captionActivity.current.delete(oldest);
      }
      return prepared.wav;
    };
    const model = settings.captionModel || settings.model;
    await checkGeminiBudget("captions", model, true);
    const splitKey = JSON.stringify([rangeKey, model, settings.prompt.glossary]);
    let parts = splitDrafts.current.get(splitKey);
    if (!parts) {
      parts = { parts: new Map() };
      splitDrafts.current.set(splitKey, parts);
      if (splitDrafts.current.size > 4) splitDrafts.current.delete(splitDrafts.current.keys().next().value!);
    }
    const getWav = () => rangeCacheRef.current.getBytes(rangeKey, extract);
    await getWav();
    audioRead(); // ここから先は通信だけ
    const audio = parts.model || useDirectCaptionAudio(durationMs)
      ? { wav: await getWav() }
      : await rangeCacheRef.current.get(rangeKey, settings.apiKey, extract, bytes =>
        withDeadline(signal, 45_000, deadline => uploadEpisodeAudio(settings.apiKey, bytes, report, undefined, deadline, "audio/wav", episodeId)));
    signal.throwIfAborted();
    const raw = await transcribeRange({
      episodeId, apiKey: settings.apiKey, model, audio, durationMs, glossary: settings.prompt.glossary,
      onStatus: report, signal, getWav, splitDrafts: parts,
    });
    splitDrafts.current.delete(splitKey);
    signal.throwIfAborted();
    report("字幕を調整しています…");
    const aligned = await measureStage("caption-alignment", async () => alignCues(raw, captionActivity.current.get(rangeKey) ?? [], durationMs, true));
    await verifyHistory();
    signal.throwIfAborted();
    rangeDrafts.current.set(rangeKey, aligned);
    const savedId = existing?.episodeId ?? newEpisodeId.current;
    if (savedId && sourceId) saveEpisodeDraft(savedId, sourceId, rangeKey, aligned);
    if (rangeDrafts.current.size > 4) {
      const oldest = rangeDrafts.current.keys().next().value;
      if (oldest !== undefined) rangeDrafts.current.delete(oldest);
    }
    return commit(aligned);
  };

  /** 書き出す前に字幕を確認・修正できるようにする。焼き込んでからでは直せないため。 */
  const prepareCaptions = async () => {
    if (!fileRef.current || !clips[selected] || abortRef.current) return;
    setError("");
    setPhase("captioning");
    setProgress(0);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await buildCaptions(selected, controller.signal);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setError(noteError("ショート", e, settings.model));
      }
    } finally {
      setPhase("ready");
      setStatus("");
      abortRef.current = null;
    }
  };

  const editCaption = (i: number, line: number, patch: Partial<Pick<CaptionCue, "text" | "speakerId" | "personOverride" | "startMs" | "endMs">>) => {
    setCaptions((prev) => {
      const list = prev[i];
      if (!list) return prev;
      const next = list.slice();
      next[line] = { ...next[line], ...patch };
      return { ...prev, [i]: next };
    });
    dropResult(i);
  };

  const removeCaption = (i: number, line: number) => {
    setCaptions((prev) => {
      const list = prev[i];
      if (!list) return prev;
      return { ...prev, [i]: list.filter((_, k) => k !== line) };
    });
    dropResult(i);
  };

  /** 1本ぶんの字幕を先に頼んでおく。ready は、端末側の音声の読み取りが済んだとき。 */
  const startCaptions = (i: number, signal: AbortSignal) => {
    const priorOrigin = captionOrigins.current.get(i);
    let front = false, latest = "", audioRead = () => {};
    const ready = new Promise<void>(resolve => { audioRead = resolve; });
    const report = (text: string) => { latest = text; if (front) setStatus(text); };
    const cues = withCaptions ? buildCaptions(i, signal, report, audioRead) : Promise.resolve<CaptionCue[]>([]);
    cues.then(audioRead, audioRead);
    /** 順番が来たら受け取る。まだなら、ここから進み具合を画面に出す。 */
    const take = () => { front = true; if (latest) setStatus(latest); return cues; };
    return { priorOrigin, ready, take };
  };

  /** 1本書き出す。字幕は用意済みのものを使う。 */
  const renderOne = async (i: number, signal: AbortSignal, prepared: CaptionCue[], priorOrigin: string | undefined) => {
    const file = fileRef.current!;
    const clip = clips[i];
    const { startSec, endSec } = rangeOf(i);
    // 先に頼んだあとで履歴の文字起こしが変わっていたら、新しいほうで作り直す
    const outdated = withCaptions && existing && (await historyCaptionPlan(startSec, endSec, signal)).origin !== captionOrigins.current.get(i);
    const segments = outdated ? await buildCaptions(i, signal) : prepared;
    const origin = captionOrigins.current.get(i);
    signal.throwIfAborted();
    if (segments.some(cue => cue.startMs === null || cue.endMs === null)) {
      throw new Error("時刻が未確定の字幕があります。字幕の下書きで時刻を入力してから、書き出しを再試行してください。");
    }
    const captionCues = displayCues(segments, speakers, priorOrigin && priorOrigin !== origin ? {} : speakerLinks[i] ?? {}, Math.round((endSec - startSec) * 1000));
    // 書き出す時点の保存内容を使う(別のタブで直していることがある)
    const parent = feature && parentOf(await getFeature(feature.episodeId));
    const { renderClip } = await loadClipLib();
    setStatus(`動画を書き出しています…(${clip.hook || `候補${i + 1}`})`);
    const [bitmap, logo] = await Promise.all([
      background ? createImageBitmap(background).catch(() => null) : null,
      hasVideo ? null : fetch(new URL("icon-192.png", document.baseURI))
        .then(response => response.ok ? response.blob() : Promise.reject())
        .then(blob => createImageBitmap(blob)).catch(() => null),
    ]);
    let blob: Blob;
    try {
      signal.throwIfAborted();
      blob = await measureStage("video-export", () => renderClip({
        recording: file,
        useVideo: hasVideo,
        background: bitmap ?? undefined,
        logo: logo ?? undefined,
        startSec,
        endSec,
        hook: clip.hook,
        episodeNumber: parent?.number,
        showName: settings.prompt.showName || "BRIDGE RADIO",
        accent: settings.accentColor,
        captionCues,
        onProgress: setProgress,
        signal,
        capability: cap ?? undefined,
        resolution,
      }), undefined, cap ? {
        height: shortHeight(resolution),
        video: cap.videoCodec,
        audio: cap.audioCodec,
        seconds: Math.round((endSec - startSec) * 1000) / 1000,
      } : undefined);
    } finally {
      bitmap?.close();
      logo?.close();
    }
    signal.throwIfAborted();
    if (withCaptions && existing && (await historyCaptionPlan(startSec, endSec, signal)).origin !== origin) {
      dropResult(i);
      throw new Error("書き出し中に履歴の字幕が更新されました。最新の字幕で再試行してください。");
    }
    const url = URL.createObjectURL(blob);
    urlsRef.current.add(url);
    setResults((prev) => {
      const old = prev[i];
      if (old) {
        URL.revokeObjectURL(old.url);
        urlsRef.current.delete(old.url);
      }
      const extension = blob.type === "video/mp4" ? "mp4" : "webm";
      const title = clip.hook || `候補${i + 1}`;
      const description = withParentTitle(clip.socialPost ?? "", parent);
      const post = [description, clip.hashtags?.join(" ")].filter(Boolean).join("\n\n");
      return { ...prev, [i]: {
        blob, url, filename: `short${i + 1}.${extension}`, title, post,
        description, parent, hashtags: clip.hashtags ?? [],
        startMs: Math.round(startSec * 1000), endMs: Math.round(endSec * 1000), captions: withCaptions,
      } };
    });
  };

  /** One decoder/encoder at a time. Commit each result before starting the next candidate. */
  const make = async (indexes: number[]) => {
    if (!fileRef.current || indexes.length === 0 || abortRef.current || !cap) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setError("");
    setBatchSummary("");
    setPhase("rendering");
    let completed = 0;
    let failed = 0;
    let next: ReturnType<typeof startCaptions> | undefined;
    try {
      for (const [index, clipIndex] of indexes.entries()) {
        if (controller.signal.aborted) break;
        setBatch({ position: index + 1, total: indexes.length, clipIndex, cancelling: false });
        setProgress(0);
        setStatus("動画の生成を準備しています…");
        try {
          const current = next ?? startCaptions(clipIndex, controller.signal);
          next = undefined;
          const cues = await current.take();
          // 書き出している間に、次の1本の字幕を頼んでおく。要求の数は変わらない。
          // 素材を同時に2か所から読むとメモリが足りなくなる端末があるので、音声の読み取りだけは先に済ませる
          if (index + 1 < indexes.length) {
            next = startCaptions(indexes[index + 1], controller.signal);
            await next.ready;
          }
          await renderOne(clipIndex, controller.signal, cues, current.priorOrigin);
          completed++;
          setFailures(prev => {
            const next = { ...prev };
            delete next[clipIndex];
            return next;
          });
        } catch (e) {
          if (controller.signal.aborted) break;
          failed++;
          const message = noteError("ショート書き出し", e, settings.model);
          setFailures(prev => ({ ...prev, [clipIndex]: message }));
        }
      }
    } finally {
      const remaining = indexes.length - completed - failed;
      setBatchSummary([
        controller.signal.aborted ? "生成を中断しました。" : "",
        `完了 ${completed}本`, `失敗 ${failed}本`,
        remaining ? `未完了 ${remaining}本` : "",
      ].filter(Boolean).join(" / "));
      abortRef.current = null;
      setBatch(null);
      setPhase("ready");
      setStatus("");
    }
  };

  /**
   * 表紙の候補になるコマを取り出す。
   * フィードで最初に目に入るのは1枚の絵なので、先頭のコマ任せにしない。
   */
  const pickFrames = async () => {
    const file = fileRef.current;
    if (!file) return;
    setError("");
    setPhase("rendering");
    setStatus("表紙の候補を取り出しています…");
    setProgress(0);
    try {
      const { sampleCoverFrames } = await loadClipLib();
      const { startSec, endSec } = rangeOf(selected);
      const found = await sampleCoverFrames(file, startSec, endSec);
      if (found.length === 0) setError("この動画からはコマを取り出せませんでした");
      setFrames((prev) => ({ ...prev, [selected]: found }));
    } catch (e) {
      setError(noteError("ショート", e, settings.model));
    } finally {
      setPhase("ready");
      setStatus("");
    }
  };

  const chooseCover = async (atSec: number) => {
    const file = fileRef.current;
    const clip = clips[selected];
    if (!file || !clip) return;
    setError("");
    setPhase("rendering");
    setStatus("表紙を書き出しています…");
    try {
      const { renderCover } = await loadClipLib();
      const blob = await renderCover({
        videoFile: file,
        atSec,
        hook: clip.hook,
        showName: settings.prompt.showName,
        accent: settings.accentColor,
      });
      const url = URL.createObjectURL(blob);
      urlsRef.current.add(url);
      setCovers((prev) => {
        const old = prev[selected];
        if (old) {
          URL.revokeObjectURL(old.url);
          urlsRef.current.delete(old.url);
        }
        return { ...prev, [selected]: { atSec, blob, url } };
      });
    } catch (e) {
      setError(noteError("ショート", e, settings.model));
    } finally {
      setPhase("ready");
      setStatus("");
    }
  };

  const completedVideos = Object.entries(results).map(([key, result]) => ({
    index: Number(key), ...result,
  }));
  const readyToShare = (videos: Result[]) => {
    if (!videos.length || typeof navigator.canShare !== "function" || typeof navigator.share !== "function") return false;
    try {
      return navigator.canShare({ files: videos.map(video => new File([video.blob], video.filename, { type: video.blob.type })) });
    } catch {
      return false;
    }
  };
  const shareVideos = async (videos: Result[]) => {
    try {
      await navigator.share({
        files: videos.map(video => new File([video.blob], video.filename, { type: video.blob.type })),
        title: videos.length === 1 ? videos[0].title : "AI STUDIO ショート動画",
      });
      setShareStatus(videos.length === 1 ? "動画を共有しました。" : "動画をまとめて共有しました。");
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setShareStatus("共有できませんでした。個別のダウンロードをお試しください。");
    }
  };

  const busy = resuming ||
    phase === "extracting" || phase === "finding" || phase === "rendering" || phase === "captioning";
  // iPhone は画面が消えると処理を止める。長い変換・書き出しの間は点けたままにする
  useEffect(() => {
    if (!busy) return;
    const lock = new ScreenWakeLock();
    void lock.start();
    return () => { void lock.stop(); };
  }, [busy]);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  useEffect(() => {
    setElapsedSeconds(0);
    if (!busy) return;
    const start = performance.now();
    const timer = window.setInterval(() => setElapsedSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);
  const { startSec, endSec } = rangeOf(selected);
  const lines = captions[selected];
  const localSpeakerIds = [...new Set(lines?.map(cue => cue.speakerId))].sort();
  const refreshExportsForNames = (...ids: string[]) => {
    clips.forEach((_, i) => {
      const linked = Object.values(speakerLinks[i] ?? {}).some(id => ids.includes(id));
      const overridden = captions[i]?.some(cue => cue.personOverride && ids.includes(cue.personOverride));
      if (linked || overridden) dropResult(i);
    });
  };
  const durationMs = Math.round((endSec - startSec) * 1000);
  const selectedLinks = speakerLinks[selected] ?? {};
  const doneCount = completedVideos.length;
  const batchTargets = checked.filter(i => !results[i] || failures[i]).sort((a, b) => a - b);
  const recommended = qualityClips(clips);
  const qualityTargets = clips.flatMap((clip, i) => recommended.includes(clip) ? [i] : []);
  const allTargets = qualityTargets.filter(i => !results[i] || failures[i]);
  const failedIndexes = Object.keys(failures).map(Number);
  const overallProgress = batch ? (batch.position - 1 + progress) / batch.total : progress;

  return (
    <>
      {error && <div className="error">⚠️ {error}</div>}

      {making && videoUnusable && (
        <div className="notice">
          <strong>この動画の映像は、この端末では読み取れない形式です。</strong>
          音声と字幕を使い、単色の背景でショートを作れます。映像も入れたいときは、スマホで撮った動画かMP4(H.264)を選んでください。
        </div>
      )}
      {checkpointError && <p role="status">制作の途中経過を端末に保存できませんでした。必要な動画を保存してから画面を閉じてください。</p>}

      {creating && (!busy || resuming) && production?.original && fileRef.current !== production.original.file && (
        <section className="card">
          <h2>前回の制作</h2>
          <p>{production.original.file.name}</p>
          <button type="button" className="primary" disabled={resuming} onClick={() => void resumeProduction()}>
            {resuming ? "保存した制作を確認中…" : "続きから再開する"}
          </button>
        </section>
      )}
      {creating && !resuming && phase === "idle" && clips.length === 0 && fileRef.current && (
        <section className="card">
          <p className="muted">{fileInfo} — 済んだ音声処理と送信はそのまま使います。</p>
          <button type="button" className="primary" onClick={() => void findCandidates()}>分析を再開する</button>
        </section>
      )}
      {creating && phase === "idle" && !analysisRef.current && <section className="card">
        <label>今回の出演者（任意）<input type="text" value={cast} placeholder="例: たかやま・にし、ゲスト 山田さん" onChange={event => onCastChange?.(event.target.value)} /></label>
        <p className="muted">文章で人を指すときの呼び名になり、概要欄のいちばん上に入ります。</p>
      </section>}
      {creating && phase === "idle" && !analysisRef.current && (
        <label className="drop card production-picker">
          <input
            type="file"
            aria-label="音声または動画を選択"
            disabled={resuming}
            accept="audio/*,video/*,.wav,.mp3,.m4a,.aac,.mp4,.mov,.m4v,.webm,.flac,.opus,.ogg,.caf"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
              e.target.value = "";
            }}
          />
          <p style={{ fontSize: "2rem", margin: "0 0 8px" }}>🎬</p>
          <p style={{ margin: 0, fontWeight: 600 }}>音声または動画を選択</p>
          <p className="muted">
            MP4 / MOV / WAV / MP3 など。会話を分析して、タイトル・概要欄とショートの候補を作ります。
            <br />
            素材は加工しません。AIに送るのは軽量化した音声だけで、動画は端末から出ません
          </p>
        </label>
      )}

      {busy && (
        <div className="card">
          <h2>⏳ {batch?.cancelling ? "中断しています…" : status || "処理中…"}</h2>
          {batch && <p role="status">
            {batch.position}本目 / 全{batch.total}本 · {clips[batch.clipIndex].hook || `候補${batch.clipIndex + 1}`}

          </p>}
          <p>経過 {elapsedSeconds}秒</p>
          <p className="muted">{fileInfo}</p>
          {(phase === "extracting" || phase === "finding" || batch) && progress > 0 && <div className="progress-track" role="progressbar" aria-label={batch ? "生成全体の進捗" : "進捗"}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(overallProgress * 100)}>
            <div className="progress-fill" style={{ width: `${Math.round(overallProgress * 100)}%` }} />
          </div>}
          {(batch || abortRef.current) && <button
            type="button"
            disabled={batch?.cancelling}
            onClick={() => {
              abortRef.current?.abort();
              if (batch) {
                setBatch({ ...batch, cancelling: true });
              } else {
                setPhase(clips.length > 0 ? "ready" : "idle");
              }
            }}
          >
            {batch ? "生成を中断" : "やめる"}
          </button>}
        </div>
      )}

      {creating && !busy && analysisRef.current && <section className="card">
        <h2>✂️ ショートの候補 {clips.length}本</h2>
        {clips.length ? <ul>{clips.slice(0, 5).map((clip, i) => <li key={i}>{clip.hook || `候補${i + 1}`}</li>)}</ul>
          : <p>単体で完結して面白い場面は見つかりませんでした。無理に作らず、別の素材で試せます。</p>}
        {clips.length > 0 && <button type="button" className="primary" onClick={() => onView?.("shorts")}>ショートを作る →</button>}
      </section>}
      {creating && copyBusy && <section className="card"><p role="status">タイトル・概要欄を作っています…{clips.length > 0 && " ショートの作成は先に進められます。"}</p></section>}
      {creating && copyError && <div className="error" role="alert">⚠️ {copyError}</div>}
      {creating && meta && <EpisodeText meta={meta} chosenTitle={chosenTitle} chapterNote={chapterNote}
        unverified={analysisRef.current ? unverified([...meta.titles, meta.description], [...analysisRef.current.facts, analysisRef.current.summary ?? "",
          ...(analysisRef.current.topics ?? []).map(topic => topic.label), cast, settings.prompt.showName, settings.prompt.showContext, settings.prompt.glossary, settings.prompt.fixedFooter, ...previousTitles]) : []}
        onChooseTitle={title => { setChosenTitle(title); if (newEpisodeId.current) void updateEpisode(newEpisodeId.current, { chosenTitle: title }); }}
        onEdit={editMeta} cast={cast}
        onCastChange={next => { onCastChange?.(next); if (newEpisodeId.current) void updateEpisode(newEpisodeId.current, { cast: next.trim() || undefined }); }} />}
      {creating && !busy && analysisRef.current && !copyBusy && <section className="card">
        <button type="button" onClick={() => { if (!meta || window.confirm("タイトルと概要欄を作り直します。手直しした内容は置き換わります。")) void makeCopy(); }}>{meta ? "🔄 文章を作り直す" : "タイトル・概要欄を作る"}</button>
        <p className="muted">設定で文体や長さを変えてから押せます。音声は送り直しません。</p>
        {!!analysisRef.current.facts.length && <details className="fold"><summary>会話の分析（音声から確認した内容）</summary>
          {analysisRef.current.summary && <p>{analysisRef.current.summary}</p>}
          <ul>{analysisRef.current.facts.map((fact, i) => <li key={i}>{fact}</li>)}</ul></details>}
      </section>}
      {creating && !busy && analysisRef.current && <TranscriptSection transcript={transcript} durationSec={analysisRef.current.durationSec} busy={!!transcriptStatus} status={transcriptStatus} onMake={() => void makeTranscript()} />}

      {view === "shorts" && !busy && !clips.length && <section className="card">
        <h2>ショート動画</h2>
        <p>先に「作成」で音声または動画を選ぶと、面白い場面の候補がここに並びます。過去の回は「履歴」から作れます。</p>
        <button type="button" className="primary" onClick={() => onView?.("create")}>作成へ</button>
      </section>}
      {existing && !busy && !clips.length && <section className="card">
        <h2>ショートの候補</h2>
        <button type="button" className="primary" disabled={!settings.apiKey} onClick={() => void findCandidates()}>この素材から候補を作る</button>
        {!settings.apiKey && <p>候補を作るにはGemini APIキーを設定してください。</p>}
      </section>}
      {making && feature && !busy && clips.length > 0 && <EpisodeInfo feature={feature} suggestedTitle={chosenTitle || meta?.titles[0] || ""} />}
      {making && batchSummary && <p role="status" className="card">{batchSummary}</p>}
      {making && clips.length > 0 && !busy && (
        <div className="card">
          <h2>✂️ ショートの候補</h2>
          <button type="button" className="primary shorts-all-generate" disabled={!cap || !allTargets.length}
            onClick={() => { setChecked(qualityTargets); void make(allTargets); }}>
            推奨ショート動画をまとめて生成
          </button>
          <p className="muted">{fileInfo}</p>
          <div className="row-buttons">
            <button type="button" disabled={checked.length === clips.length} onClick={() => setChecked(clips.map((_, i) => i))}>全選択</button>
            <button type="button" disabled={!checked.length} onClick={() => setChecked([])}>全解除</button>
          </div>
          <p>{checked.length}本を選択 · {batchTargets.length}本を生成</p>

          {clips.map((c, i) => {
            const r = rangeOf(i);
            return (
              <div
                key={i}
                className={`title-option${i === selected ? " chosen" : ""}`}
                style={{ display: "block" }}
              >
                <label className="check">
                  <input type="checkbox" checked={checked.includes(i)} onChange={event => {
                    const enabled = event.currentTarget.checked;
                    setChecked(prev => enabled ? [...prev, i] : prev.filter(index => index !== i));
                  }} />
                  {c.hook || `候補${i + 1}`}を一括生成に含める
                </label>
                <button type="button" aria-pressed={i === selected} onClick={() => setSelected(i)}>
                  {i === selected ? "★ " : ""}
                  {results[i] ? "✅ " : ""}
                  {c.hook || "(見出しなし)"}
                </button>
                <div className="muted" style={{ marginTop: 4 }}>
                  {fmt(r.startSec)}〜{fmt(r.endSec)}({Math.round(r.endSec - r.startSec)}秒)
                  {c.why ? ` ・ ${c.why}` : ""}
                </div>
                {failures[i] && <div className="error">
                  <p>{failures[i]}</p>
                  <button type="button" disabled={!cap} onClick={() => void make([i])}>候補{i + 1}を再試行</button>
                </div>}
                <ClipDetails clip={c} />
              </div>
            );
          })}

          <div className="clip-trim">
            <div className="muted">
              書き出す範囲: {fmt(startSec)} 〜 {fmt(endSec)}({Math.round(endSec - startSec)}秒)
            </div>
            <div className="row-buttons">
              <button onClick={() => nudge(selected, "start", -3)}>開始 -3秒</button>
              <button onClick={() => nudge(selected, "start", 3)}>開始 +3秒</button>
              <button onClick={() => nudge(selected, "end", -3)}>終了 -3秒</button>
              <button onClick={() => nudge(selected, "end", 3)}>終了 +3秒</button>
            </div>
          </div>

          <p className="muted">ショートの音声には、選択した収録素材の音声をそのまま使います。</p>
          {existing && (
            <CaptionPreview key={`audio:${selected}:${startSec}:${endSec}`}
              load={async () => (await loadClipLib()).createCaptionPreview(fileRef.current!, startSec, endSec)} />
          )}

          {!hasVideo && (
            <label>
              ショートの背景画像（任意）
              <input type="file" className="shorts-asset-picker" accept="image/*" onChange={e => {
                setBackground(e.target.files?.[0] ?? null);
                clips.forEach((_, i) => dropResult(i));
              }} />
            </label>
          )}

          <label className="check">
            <input
              type="checkbox"
              checked={withCaptions}
              onChange={(e) => {
                setWithCaptions(e.target.checked);
                clips.forEach((_, i) => dropResult(i));
              }}
            />
            <span>
              字幕を入れる
              <br />
              <span className="muted">
                {existing?.transcript?.length ? "区間をカバーする保存済みの書き起こしを使い、不足時は区間だけ生成します。" : "選んだ区間だけを書き起こします。"}
              </span>
            </span>
          </label>

          {cap === null && (
            <p className="muted">
              この端末では動画を書き出せません(WebCodecs 非対応)。ブラウザを更新するか、パソコンでお試しください。
            </p>
          )}
          {cap && <p className="muted">{cap.mp4 ? "出力形式 MP4（H.264 / AAC）" : "出力形式 WebM。SNS投稿用のMP4は対応する端末で書き出してください。"}</p>}

          <label>
                次の書き出しの画質
                <select value={resolution} onChange={event => setResolution(event.target.value === "sns" ? "sns" : Number(event.target.value) as ShortResolution)}>
                  <option value="sns">RETRO STANDARD（SNS対応・720 × 1280）</option>
                  <option value={360}>360 × 640・15fps（確認用）</option>
                  <option value={720}>720 × 1280・30fps（直接描画）</option>
                  <option value={1080}>1080 × 1920・30fps（高画質）</option>
                </select>
              </label>
          {resolution === 360 && <p className="muted">投稿用はRETRO STANDARD（SNS対応）を選んでください。</p>}
          {cap && (
            <>
              {withCaptions && !lines && (
                <button onClick={prepareCaptions}>📝 先に字幕を作って確認する</button>
              )}
              <button className="primary" onClick={() => void make([selected])}>
                🎬 この範囲を縦型ショートにする
              </button>
              <button type="button" className="primary" disabled={!batchTargets.length} onClick={() => void make(batchTargets)}>
                選択した動画をまとめて生成
              </button>
              {failedIndexes.length > 0 && (
                <button type="button" onClick={() => void make(failedIndexes)}>失敗した動画だけ再試行</button>
              )}
            </>
          )}
        </div>
      )}

      {/* 焼き込む前に直せるようにする。動画にしてからでは直せない */}
      {making && lines && !busy && withCaptions && (
        <div className="card">
          <h2>📝 字幕の下書き</h2>
          {lines.some(cue => /^[12]:/.test(cue.speakerId)) && (
            <p>分割で作った字幕です。区間をまたぐ話者名と、区間の境目を確認してください。</p>
          )}
          <p className="muted">
            聞き間違いがあればここで直せます。直した内容がそのまま動画に焼き込まれます。
            <br />
            番組名や相方の名前をよく間違えるなら、設定の「この番組でよく出る言葉」に入れておくと次から間違えにくくなります。
          </p>
          {lines.length === 0 && <p className="muted">この区間では話し声が拾えませんでした。</p>}
          {lines.length > 0 && (
            <>
              <CaptionPreview
                key={`${selected}:${startSec}:${endSec}`}
                cues={displayCues(lines, speakers, selectedLinks, durationMs)}
                load={async () => (await loadClipLib()).createCaptionPreview(fileRef.current!, startSec, endSec)}
              />
              <SpeakerAssignments
                localIds={localSpeakerIds}
                speakers={speakers}
                links={selectedLinks}
                onName={(id, name) => {
                  setSpeakers(prev => prev.map(person => person.id === id ? { ...person, name } : person));
                  refreshExportsForNames(id);
                }}
                onAdd={localId => {
                  const next = addSpeaker(speakers);
                  setSpeakers(next);
                  if (localId) {
                    setSpeakerLinks(prev => ({ ...prev, [selected]: { ...prev[selected], [localId]: next[next.length - 1].id } }));
                    dropResult(selected);
                  }
                }}
                onLink={(localId, id) => {
                  setSpeakerLinks(prev => ({ ...prev, [selected]: { ...prev[selected], [localId]: id } }));
                  dropResult(selected);
                }}
                onSwap={(a, b) => {
                  setSpeakers(prev => swapSpeakerNames(prev, a, b));
                  refreshExportsForNames(a, b);
                }}
              />
              {lines.map((cue, k) => (
                <div key={k} className="caption-edit">
                  <p className="muted">{formatCueTime(cue.startMs)} – {formatCueTime(cue.endMs)} {cue.needsReview && "・要確認"}</p>
                  <div className="caption-row">
                    <select aria-label={`話者 ${k + 1}`} value={cue.personOverride ?? cue.speakerId}
                      onChange={e => {
                        const id = e.target.value;
                        editCaption(selected, k, id.startsWith("person-") ? { personOverride: id }
                          : { speakerId: id, personOverride: undefined });
                      }}>
                      <optgroup label="候補内の話者">
                        {[...new Set([...localSpeakerIds, "不明"])].map(id => <option key={id}>{id}</option>)}
                      </optgroup>
                      {speakers.length > 0 && <optgroup label="出演者を直接指定">
                        {speakers.map((person, i) => <option key={person.id} value={person.id}>
                          {person.name.trim() || `出演者 ${i + 1}`}
                        </option>)}
                      </optgroup>}
                    </select>
                    <input aria-label={`字幕 ${k + 1}`} value={cue.text}
                      onChange={e => editCaption(selected, k, { text: e.target.value })} />
                    <button type="button" className="caption-del" onClick={() => removeCaption(selected, k)} aria-label={`字幕 ${k + 1} を削除`}>✕</button>
                  </div>
                  <details className="fold">
                    <summary>時刻を調整（秒）</summary>
                    <div className="row-buttons">
                      {(["startMs", "endMs"] as const).map(field => {
                        const label = field === "startMs" ? "開始" : "終了";
                        return <label key={field}>{label}
                          <input aria-label={`字幕 ${k + 1} の${label}秒`} type="number" min={0}
                            max={durationMs / 1000} step="0.001" inputMode="decimal"
                            value={cue[field] === null ? "" : cue[field]! / 1000}
                            onChange={e => {
                              const n = e.currentTarget.valueAsNumber;
                              editCaption(selected, k, { [field]: Number.isFinite(n) ? Math.round(n * 1000) : null });
                            }} />
                        </label>;
                      })}
                    </div>
                    {(cue.startMs === null || cue.endMs === null || cue.startMs >= cue.endMs || cue.startMs < 0 || cue.endMs > durationMs) &&
                      <p className="muted">開始・終了が確定するまで、この字幕は表示されません。</p>}
                  </details>
                </div>
              ))}
            </>
          )}
        </div>
      )}

      {/* 表紙。フィードで最初に目に入る1枚なので、先頭のコマ任せにしない */}
      {making && hasVideo && clips.length > 0 && !busy && cap !== null && (
        <div className="card">
          <h2>🖼 表紙(カバー画像)</h2>
          <p className="muted">
            フィードで最初に目に入るのは動画ではなく<strong>1枚の絵</strong>です。先頭のコマが
            たまたま目を閉じていたり見切れていたりすると、それだけで見られなくなります。
            <br />
            区間の中から選んで、見出し入りの 1080×1920 で書き出します。Instagram も YouTube も
            表紙だけ別の画像を上げられます(動画そのものには手を入れないので、音とのずれは出ません)。
          </p>

          {!frames[selected] && (
            <button onClick={pickFrames}>🎞 この区間から表紙の候補を出す</button>
          )}

          {frames[selected] && frames[selected].length > 0 && (
            <div className="cover-strip">
              {frames[selected].map((f) => (
                <button
                  key={f.atSec}
                  className={`cover-thumb${covers[selected]?.atSec === f.atSec ? " chosen" : ""}`}
                  onClick={() => void chooseCover(f.atSec)}
                >
                  <img src={f.thumb} alt="" />
                  <span className="muted">{fmt(f.atSec)}</span>
                </button>
              ))}
            </div>
          )}

          {covers[selected] && (
            <>
              <img className="card-preview" src={covers[selected].url} alt="表紙" />
              <a
                className="dl"
                href={covers[selected].url}
                download={`cover${selected + 1}.jpg`}
              >
                ⬇️ 表紙をダウンロード({Math.round(covers[selected].blob.size / 1024)} KB)
              </a>
            </>
          )}
        </div>
      )}

      {making && doneCount > 0 && (
        <section className="card">
          <h2>📱 書き出した動画({doneCount}本)</h2>
          {!busy && doneCount > 1 && readyToShare(completedVideos) && (
            <button type="button" onClick={() => void shareVideos(completedVideos)}>完成動画をまとめて共有・保存</button>
          )}
          {shareStatus && <p role="status">{shareStatus}</p>}
          {completedVideos.map(video => (
            <div key={video.index} className="clip-result">
              <h3>{video.title}</h3>
              {!busy && <video className="card-preview" src={video.url} controls playsInline preload="none" />}
              <a className="dl" href={video.url} download={video.filename}>
                ⬇️ {video.filename} を保存（{(video.blob.size / 1024 / 1024).toFixed(1)} MB）
              </a>
              {!busy && readyToShare([video]) && (
                <button type="button" onClick={() => void shareVideos([video])}>共有・保存</button>
              )}
              <PostIssues title={video.title} body={video.post} />
              <details className="fold">
                <summary>投稿文・ハッシュタグ</summary>
                <label>投稿文（{video.title}）
                  <textarea value={video.description} disabled={busy} onChange={event => {
                    const description = event.target.value;
                    const original = video.parent ? [parentEnding(video.parent), legacyParentEnding(video.parent)].find(ending => description.endsWith(ending)) : undefined;
                    const social = original ? description.slice(0, -original.length).trimEnd() : description;
                    setClips(previous => previous.map((clip, index) => index === video.index ? { ...clip, socialPost: social } : clip));
                    setResults(previous => {
                      const result = previous[video.index];
                      if (!result || result.url !== video.url) return previous;
                      const post = [withParentTitle(description, result.parent), result.hashtags.join(" ")].filter(Boolean).join("\n\n");
                      return { ...previous, [video.index]: { ...result, description, post } };
                    });
                  }} />
                </label>
                {video.hashtags.length > 0 && <p>{video.hashtags.join(" ")}</p>}
                {video.post && <CopyButton text={video.post} label="投稿文とハッシュタグをコピー" />}
              </details>
            </div>
          ))}
        </section>
      )}

      {doneCount > 0 && fileRef.current && (
        <div hidden={!making}><DriveSavePanel videos={completedVideos} source={fileRef.current} encoding={busy} /></div>
      )}

      {creating && (clips.length > 0 || analysisRef.current) && !busy && (
        <div className="card">
          <button
            onClick={() => {
              setClips([]);
              setChecked([]);
              setFailures({});
              setBatchSummary("");
              setShareStatus("");
              setPhase("idle");
              clearCopy();
              sourceAudioRef.current = null;
              sentRef.current = null;
              rangeCacheRef.current.clear();
              fileRef.current = null;
              setNudges({});
              setCaptions({});
              setSpeakers([]);
              setSpeakerLinks({});
              captionActivity.current.clear();
              rangeDrafts.current.clear();
              splitDrafts.current.clear();
              newEpisodeId.current = undefined;
              setSessionId(undefined);
              for (const u of urlsRef.current) URL.revokeObjectURL(u);
              urlsRef.current.clear();
              setResults({});
              setFrames({});
              setCovers({});
            }}
          >
            別の素材にする
          </button>
        </div>
      )}
    </>
  );
}
