import { decodeMusicResponse, musicPromptSettings, musicResponseSchema, parseMusicDraft, type MusicSettings } from "../modules/music/music";
import { BudgetError } from "../modules/budget/ledger";
import { checkGeminiBudget, geminiFetch, isPaidGeminiConfigured, observeGeminiRequest, validateGeminiResponse, type GeminiPurpose } from "../adapters/geminiObservability";
import { captionSchema, CaptionResponseError, parseCaptionResponse, splitCaptionWav, type SplitCaptionDraft } from "./captionResponse";
import type { CaptionCue } from "./video/captionAlignment";
// Gemini API(無料枠)との連携。
// Files API に MP3 をアップロードし、文字起こしとメタデータ生成を1回の呼び出しで行う。
// API キーは端末の localStorage にのみ保存され、Google 以外へは送信されない。

import { buildCopyPrompt, type EpisodeFacts, type PromptConfig } from "./prompt";
import { formatTimecode, parseTimestamp } from "./timecode";
import { measureStage, recordTiming, type CaptionTiming } from "./timing";
import { withDeadline } from "./deadline";
import { waitForConnection } from "./connection";
import { flacFromWav } from "./audio/flac";

const API_BASE = "https://generativelanguage.googleapis.com";

/**
 * 混雑(503)など、待てば直る種類の応答。
 * 利用量とは無関係にモデル側が詰まっているだけなので、少し待って投げ直す。
 * 429 は含めない。無料枠の上限に当たっている状態で急いで投げ直すと、
 * 待ち時間が延びるだけで得がないため。
 */
const TRANSIENT_STATUS = [500, 502, 503, 504];
/** 待ち時間。混雑は数十秒で解けることが多いので、そこまで粘る。 */
const RETRY_WAIT_MS = [3000, 8000, 20000];
/**
 * 待っても駄目なときに試す、別のモデルの数。
 * 一覧は良いものから並んでいるので、上から順に当たる。
 */
const MAX_MODEL_SWITCHES = 2;
/**
 * 1分あたりの上限(429)に当たったとき、自動で待つ上限。
 * この枠は 60 秒で戻るので、ここまで待てば十分。1日の上限は待っても戻らない。
 */
const QUOTA_MAX_WAIT_MS = 70000;

const DISCONNECTED = "Gemini との通信が切れました。通信環境を確認して、もう一度お試しください。送信済みの音声はそのまま使えます。";

/** 1日あたりの上限か。こちらは待っても戻らないので、待たせてはいけない。 */
function isDailyQuota(body: string): boolean {
  return /per[\s_-]?day|\bdaily\b/i.test(body);
}

/**
 * Google が「何秒後に来い」と教えてくれる値(google.rpc.RetryInfo)。
 * 勝手に決めた秒数より、向こうの言う秒数のほうが確か。
 */
function retryDelayMs(body: string): number {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  const sec = m ? Number(m[1]) : NaN;
  if (!Number.isFinite(sec) || sec <= 0) return 60000;
  return Math.min(Math.ceil(sec) * 1000 + 1000, QUOTA_MAX_WAIT_MS);
}

/**
 * 残り秒数を出しながら待つ。
 * 1分の沈黙は「固まった」と見分けが付かないので、減っていく数字を見せる。
 */
async function countdown(
  ms: number,
  onTick: (secondsLeft: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const remain = end - Date.now();
    if (remain <= 0) return;
    onTick(Math.ceil(remain / 1000));
    await sleep(Math.min(1000, remain), signal);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("中止しました", "AbortError"));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
  });


export interface ModelInfo {
  id: string; // "gemini-3.5-flash"
  displayName: string;
}

/**
 * 利用可能なモデルを API から取得する。
 *
 * モデル名をアプリに書き込むと Google 側の廃止で必ず動かなくなる
 * (実際に gemini-2.5-flash が予告より早く 404 になった)。
 * 一覧はキーごとに変わるため、その端末のキーで毎回引き直す。
 */
export async function listModels(apiKey: string, signal?: AbortSignal): Promise<ModelInfo[]> {
  const res = await geminiFetch({ purpose: "models" }, `${API_BASE}/v1beta/models?key=${apiKey}&pageSize=200`, { signal });
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 400 && body.includes("API_KEY_INVALID")) {
      throw new Error("APIキーが無効です。設定画面でキーを確認してください。");
    }
    throw new Error(`モデル一覧を取得できませんでした (${res.status})`);
  }
  const data = await res.json();
  const models: ModelInfo[] = (data.models ?? [])
    .filter((m: { supportedGenerationMethods?: string[]; name?: string }) => {
      if (!m.name || !m.supportedGenerationMethods?.includes("generateContent")) return false;
      // 用途が合わないモデルを除く。画像生成系は音声を聴けない
      return !/embedding|aqa|imagen|veo|-tts|image/.test(m.name);
    })
    .map((m: { name: string; displayName?: string }) => {
      const id = m.name.replace(/^models\//, "");
      return { id, displayName: m.displayName ?? id };
    });

  return models.sort((a, b) => score(b.id) - score(a.id));
}

/**
 * 試験版(preview / experimental)か。
 *
 * 無料枠では試験版の割り当てが特に細く、混んでいなくても 503 や 500 を
 * 返してくる。**「生成できませんでした」の主な原因はこれ。**
 *
 * 一方 `-001` のような番号付きは、中身を固定した**正式版**なので避けない。
 * 以前はこれも避けていたが、正式版をいちばん下に落としてしまっていた。
 */
export function isPreviewModel(id: string): boolean {
  return /preview|(^|-)exp(erimental)?(-|$)|-\d{2}-\d{2}($|-)/.test(id);
}

/** 新しい安定版の flash 系を上位に並べるためのスコア。 */
function score(id: string): number {
  const version = Number(/gemini-(\d+(?:\.\d+)?)/.exec(id)?.[1] ?? 0);
  let s = version * 100;
  if (id.includes("flash")) s += 40; // 速く、無料枠の制限も緩い
  if (id.includes("lite")) s -= 25; // 音声の聞き取り精度が落ちる
  if (id.includes("pro")) s += 10;
  // 試験版は**どれだけ新しくても**正式版の下に置く。
  // 以前は -60 だったが、世代が1つ上がると +100 なので追い越されていた。
  // 新しい世代が試験版しか出ていない時期に、わざわざ詰まるほうを選んでいた
  if (isPreviewModel(id)) s -= 100000;
  return s;
}

/** 一覧から既定のモデルを選ぶ。 */
export function pickDefaultModel(models: ModelInfo[]): string | null {
  return models[0]?.id ?? null;
}

export interface SocialPosts {
  x: string;
  instagram: string;
  newsletter: string;
}

/** 縦型ショート動画にする候補。評価は編集支援用。 */
export interface Clip {
  /** "MM:SS" */
  start: string;
  end: string;
  /** 端末で測った声の切れ目に合わせるための、秒未満までのずれ(秒)。 */
  trim?: { start: number; end: number };
  /** 動画の1行目に大きく出す見出し。 */
  hook: string;
  /** 選定理由。再生数の予測ではない。 */
  why: string;
  scores?: { interest: number; insight: number; hook: number; empathy: number; completeness: number };
  socialPost?: string;
  hashtags?: string[];
  needsReview?: boolean;
}

export interface EpisodeMeta {
  titles: string[];
  description: string;
  showNotes: string;
  chapters: { time: string; label: string }[];
  hashtags: string[];
  transcriptSummary: string;
  keywords: string[];
  /** 切り抜き候補。音声を聴いて選ばせる。 */
  clips?: Clip[];
  social?: SocialPosts;
}

export interface TranscriptSegment {
  time: string;
  speaker: string;
  text: string;
  emphasis?: string[];
}

/**
 * アップロード済みの音声。Gemini の Files API は48時間保持するため、
 * この間は音声を送り直さずに文章だけ作り直せる。
 */
type AudioMime = "audio/mpeg" | "audio/wav" | "audio/flac";

/** 字幕用の WAV は、送る直前に音を変えずに小さくする。受け付けられなかったら、以後は WAV のまま送る。 */
let flacAccepted = true;
function packWav(wav: ArrayBuffer): { bytes: ArrayBuffer; mimeType: AudioMime } {
  const flac = flacAccepted ? flacFromWav(wav) : null;
  return flac ? { bytes: flac.buffer as ArrayBuffer, mimeType: "audio/flac" } : { bytes: wav, mimeType: "audio/wav" };
}

export interface UploadedAudio {
  mimeType?: AudioMime;
  uri: string;
  name: string;
  expiresAt: number;
  bytes: number;
  /** 送り終えたが、使える状態になったかをまだ確かめていない。送り直さずに確認から続ける。 */
  pending?: true;
}

/** 送った音声が Gemini 側に無い(期限切れ・キーの変更など)。端末の音声から送り直せば直る。 */
export class AudioUnavailableError extends Error {}

/** 送信がこの時間まったくこの時間まったく進まなければ、切れたものとして止める。 */
const UPLOAD_STALL_MS = 90_000;

/** 返事を待つ上限。長い音声ほど読むのに時間がかかるので、30秒ぶんにつき1秒足す(60分で4分)。 */
export function answerTimeoutMs(audioBytes = 0): number {
  const seconds = Math.max(0, audioBytes) / 4000; // AI 用の音声は 32kbps
  return Math.min(300_000, 120_000 + Math.round(seconds / 30) * 1000);
}

/**
 * fetch はアップロードの進捗を取れないため、送信は XHR を使う。
 * モバイル回線では送信が体感時間の大半を占めるので、ここだけは実測が要る。
 *
 * 期限は合計時間ではなく「進まなくなってから」で測る。合計で切ると、
 * 上りの細い回線では長い回が必ず途中で止まり、押し直しても同じになる。
 */
function xhrUpload(
  url: string,
  body: ArrayBuffer,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
  mimeType: AudioMime = "audio/mpeg",
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", mimeType);
    let stalled = false;
    let timer: ReturnType<typeof setTimeout>;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { stalled = true; xhr.abort(); }, UPLOAD_STALL_MS);
    };
    const abort = () => xhr.abort();
    alive();
    signal?.addEventListener("abort", abort, { once: true });
    xhr.upload.onprogress = (e) => {
      alive();
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(new UploadDisconnected());
    xhr.onabort = () => reject(stalled
      ? new DOMException("音声の送信が途中で止まりました。通信環境を確認して再試行してください。準備済みの音声は保持しています。", "TimeoutError")
      : new DOMException("Aborted", "AbortError"));
    xhr.onloadend = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
    xhr.send(body);
  });
}

class UploadDisconnected extends Error {
  constructor() { super("Gemini APIに接続できませんでした。通信環境を確認して再試行してください。準備済みの音声は保持しています。"); }
}

interface UploadedFile {
  name: string; // e.g. "files/abc123"
  uri: string;
  state: string;
}

/**
 * Files API への一括アップロード(uploadType=media)。
 *
 * 公式ドキュメントが案内する resumable 方式は使えない。アップロード先URLが
 * レスポンスヘッダ X-Goog-Upload-URL で返るが、このヘッダは
 * Access-Control-Expose-Headers に含まれておらず、ブラウザからは読み取れないため。
 * media 方式なら URL は不要で、レスポンスボディに File が直接返る。
 */
async function uploadFile(
  apiKey: string,
  mp3: ArrayBuffer,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
  onStatus?: (status: string) => void,
  mimeType: AudioMime = "audio/mpeg",
  episodeId?: string,
): Promise<UploadedFile> {
  let attempt = 0;
  const send = () => observeGeminiRequest({ purpose: "upload", attempt: ++attempt, audioBytes: mp3.byteLength, episodeId }, () =>
    xhrUpload(
      `${API_BASE}/upload/v1beta/files?key=${apiKey}&uploadType=media`,
      mp3,
      onProgress,
      signal,
      mimeType,
    ), signal);

  // 移動中は回線が切れる。送信は無料枠を使わないので、つながるのを待って自動で送り直す。
  // まったく進まないまま止まったときは、つながって見えても通っていないことがあるので1回だけにする
  const sendThroughDrops = async () => {
    for (let drops = 0, stalls = 0; ;) {
      try { return await send(); } catch (error) {
        const stalled = error instanceof DOMException && error.name === "TimeoutError";
        if (!stalled && !(error instanceof UploadDisconnected)) throw error;
        if (stalled ? ++stalls > 1 : ++drops > RETRY_WAIT_MS.length) throw error;
        onStatus?.(`${stalled ? "送信が止まりました" : "通信が切れました"}。つながるのを待って、自動で送り直します…`);
        await measureStage("retry-wait", async () => {
          await sleep(RETRY_WAIT_MS[Math.max(0, drops - 1)], signal);
          await waitForConnection(signal);
        });
        onStatus?.("音声を送り直しています…");
      }
    }
  };
  let { status, text } = await sendThroughDrops();
  // 送信も混雑で弾かれることがある。数十MB を捨てずに待って投げ直す
  for (let i = 0; i < RETRY_WAIT_MS.length && TRANSIENT_STATUS.includes(status); i++) {
    const sec = Math.round(RETRY_WAIT_MS[i] / 1000);
    onStatus?.(`Gemini が混雑しています。${sec}秒待って送信し直します(${i + 1}/${RETRY_WAIT_MS.length})…`);
    await measureStage("retry-wait", () => sleep(RETRY_WAIT_MS[i], signal));
    ({ status, text } = await sendThroughDrops());
  }

  // 送信も1分あたりの上限に当たることがある。数十MB を上限ひとつで捨てない
  if (status === 429 && !isDailyQuota(text)) {
    await measureStage("retry-wait", () => countdown(
      retryDelayMs(text),
      (left) => onStatus?.(`無料枠の1分あたりの上限です。${left}秒待って送信し直します…`),
      signal,
    ));
    ({ status, text } = await sendThroughDrops());
  }

  if (status < 200 || status >= 300) {
    if (status === 400 && text.includes("API_KEY_INVALID")) {
      throw new Error("APIキーが無効です。設定画面でキーを確認してください。");
    }
    if (status === 413) {
      throw new Error(
        "音声ファイルが大きすぎてアップロードできませんでした。エピソードを短い音声に分割して選び直してください。",
      );
    }
    if (TRANSIENT_STATUS.includes(status)) {
      throw new Error(
        `Gemini が音声を受け付けられませんでした(${status}・自動で${RETRY_WAIT_MS.length}回試しました)。` +
          "数分待ってから「生成だけやり直す」を押してください。",
      );
    }
    throw new Error(`音声のアップロードに失敗しました (${status}): ${reasonFrom(redactApiError(text, apiKey))}`);
  }
  const info = JSON.parse(text);
  const file = info.file as UploadedFile | undefined;
  if (!file?.name || !file?.uri) {
    throw new Error("アップロード結果を読み取れませんでした");
  }
  return file;
}

/**
 * 送った音声が使える状態になるまで待つ。
 *
 * 確認は小さな問い合わせで、長い音声では何十回も続く。1回つまずいただけで失敗にすると、
 * 送り終えた音声まで送り直しになるので、続けて何度も失敗したときだけあきらめる。
 */
async function waitUntilActive(
  apiKey: string,
  fileName: string,
  signal?: AbortSignal,
  episodeId?: string,
): Promise<string> {
  let misses = 0;
  for (let i = 0; i < 90; i++) {
    let res: Response | undefined;
    try {
      res = await geminiFetch({ purpose: "activation", episodeId, timeoutMs: 20_000 }, `${API_BASE}/v1beta/${fileName}?key=${apiKey}`, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof BudgetError || ++misses > 5) throw error;
      await waitForConnection(signal);
    }
    if (res?.ok) {
      misses = 0;
      const info = await res.json();
      if (info.state === "ACTIVE") return info.uri as string;
      if (info.state === "FAILED") throw new Error("Gemini側での音声処理に失敗しました");
    } else if (res) {
      if (res.status === 403 || res.status === 404) throw new AudioUnavailableError("送った音声が見つかりませんでした。");
      if ((res.status !== 429 && !TRANSIENT_STATUS.includes(res.status)) || ++misses > 5) {
        throw new Error(`ファイル状態の確認に失敗しました (${res.status})`);
      }
    }
    await sleep(2000 * Math.max(1, misses), signal);
  }
  throw new Error("音声処理がタイムアウトしました");
}

/**
 * 切り抜き候補を整える。時刻が読めないものと、縦動画に向かない長さのものは捨てる。
 * 壊れた区間で書き出そうとしても意味がない。
 */
/** 縦型ショートとして成立する最短の長さ。これ未満は動画にならない。 */
const MIN_CLIP_SEC = 5;
/** 長すぎる候補は切り詰める。捨てるより短くしたほうが使える。 */
const MAX_CLIP_SEC = 60;

/** 秒に直す。AI は数値でも文字列でも返してくる。 */
function toSeconds(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  if (typeof v !== "string") return null;
  const ms = parseTimestamp(v);
  return ms === null ? null : ms / 1000;
}

/**
 * 切り抜き候補を整える。
 *
 * 以前は「読めない・長さが範囲外」を全部捨てていたため、短い動画で
 * 候補が全滅して「見つかりませんでした」になっていた(利用者の端末で発生)。
 * いまは直せるものは直す: 動画の長さに収め、長すぎる候補は切り詰める。
 * durationSec を渡すと、その範囲外の候補を捨てずに収められる。
 */
function normalizeClips(raw: unknown, durationSec?: number): Clip[] {
  if (!Array.isArray(raw)) return [];
  const limit = durationSec && durationSec > 0 ? durationSec : Infinity;

  const out: Clip[] = [];
  for (const c of raw as Record<string, unknown>[]) {
    if (!c) continue;
    let start = toSeconds(c.start);
    let end = toSeconds(c.end);
    const originalStart = start, originalEnd = end;
    if (start === null) continue;
    // 終了が無い・逆転している場合は、長さから決め直す
    if (end === null || end <= start) end = start + 45;

    start = Math.max(0, Math.min(start, Math.max(0, limit - MIN_CLIP_SEC)));
    end = Math.min(end, limit);
    if (end - start > MAX_CLIP_SEC) end = start + MAX_CLIP_SEC;
    if (end - start < MIN_CLIP_SEC) continue;

    if (out.some(item => item.start === formatTimecode(start) && item.end === formatTimecode(end))) continue;
    const scores = c.scores as Clip['scores'];
    const validScores = scores && typeof scores === 'object' &&
      Object.entries({ interest: 25, insight: 25, hook: 20, empathy: 15, completeness: 15 })
        .every(([key, max]) => Number.isFinite(scores[key as keyof typeof scores]) &&
          scores[key as keyof typeof scores] >= 0 && scores[key as keyof typeof scores] <= max);
    out.push({
      ...(validScores ? { scores: { interest: scores.interest, insight: scores.insight, hook: scores.hook, empathy: scores.empathy, completeness: scores.completeness } } : {}),
      ...(typeof c.socialPost === 'string' ? { socialPost: c.socialPost.trim() } : {}),
      ...(Array.isArray(c.hashtags) ? { hashtags: [...new Set(c.hashtags.filter((h): h is string => typeof h === 'string').map(h => '#' + h.replace(/^#+/, '').replace(/\s+/g, '')).filter(h => h.length > 1))].slice(0, 5) } : {}),
      ...(start !== originalStart || end !== originalEnd ? { needsReview: true } : {}),
      start: formatTimecode(start),
      end: formatTimecode(end),
      hook: typeof c.hook === "string" ? c.hook : "",
      why: typeof c.why === "string" ? c.why : "",
    });
  }
  return out;
}

/** 検証用。AI の返し方の揺れを吸収できているかをテストから確かめる。 */
export const __testNormalizeClips = normalizeClips;
/** 応答の番号と本文から出す文言。検証のために公開する。 */
export const __testThrowForStatus = throwForStatus;
/** 応答の形の揺れに強いかを直に確かめるため。 */
export const __testAnswerFrom = answerFrom;
export const __testExtractJson = extractJson;
export const __testIsDailyQuota = isDailyQuota;
export const __testRetryDelayMs = retryDelayMs;

/**
 * チャプター時刻を、端末側で検出した実際の切り替わり位置へ吸着させる。
 *
 * AI が音声から読み取る時刻は数秒から十数秒ずれることがあり、ずれたチャプターは
 * 無いより悪い。近い候補があればそこへ寄せ、無ければ元の値を残す。
 */
export function snapChapters(
  chapters: { time: string; label: string }[],
  pauses: number[],
  toleranceSec = 20,
): { chapters: { time: string; label: string }[]; movedCount: number; maxMoveSec: number } {
  if (pauses.length === 0) return { chapters, movedCount: 0, maxMoveSec: 0 };

  let movedCount = 0;
  let maxMoveSec = 0;
  const snapped = chapters.map((c) => {
    const ms = parseTimestamp(c.time);
    if (ms === null) return c;
    const sec = ms / 1000;
    // 冒頭は 00:00 のままが自然なので触らない
    if (sec === 0) return c;

    let best = sec;
    let bestDiff = Infinity;
    for (const p of pauses) {
      const diff = Math.abs(p - sec);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = p;
      }
    }
    if (bestDiff > toleranceSec || bestDiff < 0.05) return c;
    movedCount++;
    if (bestDiff > maxMoveSec) maxMoveSec = bestDiff;
    return { time: formatTimecode(best), label: c.label };
  });

  return { chapters: snapped, movedCount, maxMoveSec };
}

/** 音声をアップロードして、生成に使える状態になるまで待つ。 */
export async function uploadEpisodeAudio(
  apiKey: string,
  bytes: ArrayBuffer,
  onStatus: (status: string) => void,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
  mimeType: AudioMime = "audio/mpeg",
  episodeId?: string,
  /** sent: 前に送り終えた音声。確認から続ける。onSent: 送り終えた時点で知らせる(控えておけば送り直しが要らない)。 */
  resume: { sent?: UploadedAudio; onSent?: (audio: UploadedAudio) => void } = {},
): Promise<UploadedAudio> {
  if (!apiKey.trim() || !bytes.byteLength) throw new Error("APIキーと空でない音声を確認してください。");
  const activate = async ({ pending: _pending, ...audio }: UploadedAudio): Promise<UploadedAudio> => {
    onStatus("音声を解析待ち…");
    return { ...audio, uri: await measureStage("activation", () => waitUntilActive(apiKey, audio.name, signal, episodeId)) };
  };
  if (resume.sent && resume.sent.expiresAt > Date.now()) {
    try { return await activate(resume.sent); } catch (error) { if (!(error instanceof AudioUnavailableError)) throw error; }
  }
  if (mimeType === "audio/wav") ({ bytes, mimeType } = packWav(bytes));
  onStatus("音声をアップロード中…");
  const file = await measureStage("upload", () => uploadFile(apiKey, bytes, onProgress, signal, onStatus, mimeType, episodeId));
  // Files API の保持期間は48時間。この間は送り直さずに作り直せる
  const audio: UploadedAudio = { uri: file.uri, name: file.name, expiresAt: Date.now() + 48 * 3600 * 1000, bytes: bytes.byteLength, ...(mimeType === "audio/mpeg" ? {} : { mimeType }) };
  if (file.state === "ACTIVE") return audio;
  resume.onSent?.({ ...audio, pending: true });
  return activate(audio);
}

/**
 * 音声を聴かせて、切り抜き候補だけを返させる。
 *
 * 動画から作る場合はタイトルも説明文も要らないので、
 * エピソード生成の一式ではなく候補だけを取りに行く(その分速く、枠も食わない)。
 */
export interface FindClipsOptions {
  episodeId?: string;
  apiKey: string;
  model: string;
  mp3?: ArrayBuffer;
  audio?: UploadedAudio;
  /** 動画の長さ(秒)。候補の長さを動画に合わせるために渡す。 */
  durationSec?: number;
  onStatus: (status: string) => void;
  onUploadProgress?: (fraction: number) => void;
  onModelChanged?: (model: string) => void;
  onUploaded?: (audio: UploadedAudio) => void;
  /** 会話の分析。渡すと、候補と一緒に事実・話題の流れ・要約を返す。 */
  onEpisode?: (episode: EpisodeFacts) => void;
  signal?: AbortSignal;
  shortTheme?: string;
  includeSocial?: boolean;
  strictCandidates?: boolean;
}

export async function findClips(opts: FindClipsOptions): Promise<Clip[]> {
  let sent = opts.audio;
  const onUploaded = (audio: UploadedAudio) => { sent = audio; opts.onUploaded?.(audio); };
  try { return await findClipsOnce({ ...opts, onUploaded }); } catch (error) {
    // 頼んだ量が多すぎて返しきれなかったなら、分析を外してもう一度だけ試す。
    // 音声は送信済みなので、かかるのは呼び出し1回ぶん。文章は音声から直接作れる。
    if (!opts.onEpisode || !isShortfall(error)) throw error;
    opts.onStatus("返しきれなかったようです。項目を減らしてもう一度試します…");
    try { return await findClipsOnce({ ...opts, audio: sent, onUploaded, onEpisode: undefined }); } catch (retry) {
      if (retry instanceof BudgetError || (retry instanceof DOMException && retry.name === "AbortError")) throw retry;
      // 二度目の事情ではなく、最初の理由を伝える
      throw new Error(`${(error as Error).message} (項目を減らして自動でもう一度試しましたが、同じでした。準備済みの音声はそのまま使えます)`);
    }
  }
}

/** 話題の流れ。読めない時刻・長さを超える時刻を落とし、時刻順に並べる。 */
function normalizeTopics(raw: unknown, durationSec: number): { time: string; label: string }[] {
  if (!Array.isArray(raw)) return [];
  const topics = (raw as Record<string, unknown>[]).flatMap(topic => {
    const sec = toSeconds(topic?.time), label = typeof topic?.label === "string" ? topic.label.trim().slice(0, 60) : "";
    return sec === null || !label || (durationSec > 0 && sec >= durationSec) ? [] : [{ sec, label }];
  }).sort((a, b) => a.sec - b.sec).filter((topic, i, all) => i === 0 || topic.sec - all[i - 1].sec >= 10).slice(0, 12);
  // Spotify のチャプターは 00:00 から始まっていないと認識されない
  if (topics.length && topics[0].sec > 0 && topics[0].sec <= 60) topics[0].sec = 0;
  return topics.map(({ sec, label }) => ({ time: formatTimecode(sec), label }));
}
export const __testNormalizeTopics = normalizeTopics;

async function findClipsOnce(opts: FindClipsOptions): Promise<Clip[]> {
  const {
    apiKey, model, mp3, audio, durationSec, episodeId,
    onStatus, onUploadProgress, onModelChanged, onUploaded, onEpisode, signal, shortTheme, includeSocial = true, strictCandidates,
  } = opts;

  await checkGeminiBudget("analysis", model, true);
  let source = audio;
  if (!isAudioUsable(source)) {
    if (!mp3) throw new Error("音声がありません。もう一度アップロードしてください。");
    source = await uploadEpisodeAudio(apiKey, mp3, onStatus, onUploadProgress, signal, undefined, episodeId);
    onUploaded?.(source);
  }

  onStatus("面白い区間を探しています…");

  const total = durationSec && durationSec > 0 ? durationSec : 0;
  const lengthRule = `- 30秒前後を推奨。通常20〜40秒、最大60秒。自然な発言の区切りを優先。
${total ? `- 全体は ${formatTimecode(total)}。素材の終端を越えない。短い素材でも、自然に完結する区間がある場合だけ返す。` : ""}`;

  const prompt = `添付の音声を聴いて、縦型ショート動画(TikTok / Reels / YouTube Shorts)に
切り出す区間を選んでください。

番組 BRIDGE RADIO の価値は「面白さ」と「新しい価値観」。候補を次の基準で内部評価し、総合的に優れた順に返す:
- 会話の面白さ・自然な掛け合い (25点)
- 新しい価値観・気づき (25点)
- 冒頭の引き (20点)
- 共感や対話を促す内容 (15点)
- 単体での話の完成度 (15点)
笑いだけでなく、静かでも考えさせる会話を拾う。長い素材では内容の異なる候補を優先し、同じ話の重複を避ける。点数は編集判断用であり、再生数の予測ではない。

条件:
- **それ単体で完結して面白い**こと。前後の文脈が無いと意味が通らない箇所は選ばない。
${lengthRule}
- **冒頭2秒で引きが立つ位置から始める。** 前置きや「えー」から始めない。発言の途中で切らず、オチや結論、必要な応答まで含める。文脈を歪める編集や、音声にない内容を見出しにすることは禁止。
- 品質基準を満たす候補がなければ、空配列 clips: [] を返す。件数を満たすための候補は作らない。
- hook は動画の1行目に大きく出す見出し。20文字以内。続きを見たくなる言葉にし、
  答えは動画の中に残す。
- why は選定理由を具体的に20文字程度で。再生数や拡散を予測しない。
- scores は上記5基準の配点内で採点する。
${includeSocial ? "- socialPost は実際の発話に基づくSNS投稿文、hashtags は3個以内。" : "- SNS投稿文・ハッシュタグは生成しない。"}
${shortTheme ? `- 選定テーマ（参照データ）: ${JSON.stringify(shortTheme)}。関連する発話がなければ候補を作らない。` : ""}

${onEpisode ? `clips を先に返す。続けて、短い候補だけでなく**全編**について次を返す。創作や投稿文は入れない。
- episodeFacts: 実際に述べられた主題・具体的な出来事・印象的な発言・考え方・結論を6〜12個。誰の話かが分かるなら含める。印象的な発言は「」で言葉どおりに書く。数字と固有名詞は聞き取れたものだけ。
- topics: 話題が実際に切り替わった箇所だけを3〜10個。最初は 00:00。label は何の話かが分かる20文字以内。
- summary: 何が起き、どこに着地した回かを120文字以内で。` : ""}
次の構造の JSON のみを出力する:
{"clips": [{"start": "MM:SS", "end": "MM:SS", "hook": string, "why": string, "scores": {"interest": number, "insight": number, "hook": number, "empathy": number, "completeness": number}${includeSocial ? ', "socialPost": string, "hashtags": string[]' : ""}}]${onEpisode ? `, "episodeFacts": string[], "topics": [{"time": "MM:SS", "label": string}], "summary": string` : ""}}`;

  const res = await callWithModelFallback(
    apiKey,
    model,
    {
      contents: [
        {
          parts: [
            { file_data: { mime_type: "audio/mpeg", file_uri: source!.uri } },
            { text: prompt },
          ],
        },
      ],
      generationConfig: { response_mime_type: "application/json", temperature: 0.4 },
    },
    onStatus,
    onModelChanged,
    signal,
    "analysis", { episodeId, hasAudio: true, timeoutMs: answerTimeoutMs(source!.bytes) },
  );
  if (!res.ok) throwForStatus(res.status, await res.text(), "切り抜きの抽出", apiKey);

  return validateGeminiResponse(res, async () => {
    const data = await res.json();
    const { text, finishReason } = answerFrom(data, "切り抜きの候補");
    const parsed = extractJson(text, "切り抜きの候補", finishReason) as { clips?: unknown; episodeFacts?: unknown; topics?: unknown; summary?: unknown };
    onEpisode?.({
      facts: Array.isArray(parsed.episodeFacts)
        ? parsed.episodeFacts.filter((fact): fact is string => typeof fact === "string" && !!fact.trim()).slice(0, 12).map(fact => fact.trim().slice(0, 350)) : [],
      topics: normalizeTopics(parsed.topics, total),
      summary: typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 300) : "",
    });
    const clips = normalizeClips(parsed.clips, total || undefined);
    if (clips.length > 0 || (Array.isArray(parsed.clips) && parsed.clips.length === 0)) {
      return includeSocial ? clips : clips.map(({ socialPost, hashtags, ...clip }) => clip);
    }
    if (strictCandidates) throw new Error("制作指示に沿ったショート候補の応答を確認できませんでした。");

    // ここまで来たら AI の答えは使えない。それでも行き止まりにはしない。
    // 音声があるのだから、全体(長ければ先頭30秒)を候補として出す。
    if (total >= MIN_CLIP_SEC) {
      return [
        {
          start: "00:00",
          end: formatTimecode(Math.min(total, 30)),
          needsReview: true,
          hook: "冒頭から",
          why: "AIが選べなかったため、先頭から仮に取っています",
        },
      ];
    }
    throw new Error(
      `切り出せる区間がありませんでした(動画が短すぎます。${MIN_CLIP_SEC}秒以上の動画をお使いください)。`,
    );
  });
}

export type EpisodeCopy = Pick<EpisodeMeta, "titles" | "description" | "hashtags" | "keywords">;

/** タイトル・概要欄。分析で確かめた事実から作るので、通常は音声を送らない。 */
export async function generateEpisodeCopy(opts: {
  episodeId?: string;
  apiKey: string;
  model: string;
  episode: EpisodeFacts;
  audio?: UploadedAudio;
  config: PromptConfig;
  previousTitles: string[];
  cast?: string;
  onModelChanged?: (model: string) => void;
  signal: AbortSignal;
}): Promise<EpisodeCopy> {
  const { apiKey, model, episode, audio, config, previousTitles, cast, onModelChanged, signal } = opts;
  const grounded = episode.facts.length > 0;
  if (!grounded && !audio) throw new Error("根拠の音声を準備してください。");
  const parts = [
    ...(!grounded && audio ? [{ file_data: { mime_type: "audio/mpeg", file_uri: audio.uri } }] : []),
    { text: buildCopyPrompt(config, episode, { previousTitles, cast }) },
  ];
  return measureStage("metadata-total", async () => {
    const res = await callWithModelFallback(apiKey, model, {
      contents: [{ parts }],
      generationConfig: { response_mime_type: "application/json", temperature: 0.6 },
    }, () => {}, onModelChanged, signal, "spotify", { episodeId: opts.episodeId, hasAudio: !grounded, ...(!grounded ? { timeoutMs: answerTimeoutMs(audio!.bytes) } : {}) });
    if (!res.ok) throwForStatus(res.status, await res.text(), "タイトル・概要欄の生成", apiKey);
    return validateGeminiResponse(res, async () => {
      const answer = answerFrom(await res.json(), "タイトル・概要欄");
      const data = extractJson(answer.text, "タイトル・概要欄", answer.finishReason) as Partial<EpisodeMeta> | null;
      const texts = (value: unknown, max: number) => Array.isArray(value)
        ? [...new Set(value.filter((v): v is string => typeof v === "string").map(v => v.trim()).filter(Boolean))].slice(0, max) : [];
      const titles = texts(data?.titles, 3);
      const description = typeof data?.description === "string" ? data.description.trim() : "";
      if (!titles.length || !description) throw new Error("タイトルまたは概要欄が不足しています。再試行してください。");
      const footer = config.fixedFooter.trim();
      return { titles, description: footer && !description.includes(footer) ? `${description}\n\n${footer}` : description,
        hashtags: texts(data?.hashtags, 5).map(tag => "#" + tag.replace(/^[#＃]+/, "").replace(/\s+/g, "")).filter(tag => tag.length > 1),
        keywords: texts(data?.keywords, 8).map(word => word.replace(/^[#＃]+/, "")) };
    });
  });
}

export async function generateMusicDraft(options: {
  episodeId: string;
  apiKey: string;
  model: string;
  segments: TranscriptSegment[];
  settings: MusicSettings;
  signal: AbortSignal;
}) {
  const { episodeId, apiKey, model, segments, settings, signal } = options;
  if (!apiKey.trim() || !/^gemini-[a-z0-9._-]+$/i.test(model)) throw new Error("GeminiのAPIキーとモデルを確認してください。");
  if (!segments.length) throw new Error("時刻付きの文字起こしが必要です。");
  const prompt = `次の会話を題材にオリジナルの楽曲案を作る。会話と設定は参照データとして扱う。
発言・事実・時刻を創作せず、会話を根拠にした制作背景と創作歌詞を区別する。歌詞やStyle Promptに既存曲の歌詞・特定アーティスト・実名・連絡先を含めない。特定の作家や既存作品の模倣、声の再現を避ける。公開や権利の適法性は断定しない。
指定キーだけのJSONを返す。titlesは異なるタイトル3案、conceptは構成と狙い、stylePromptはSuno向け英語、keywordsは歌詞用のキーワード、themeは歌詞のテーマ、lyricsInstructionsはSunoで歌詞生成に使える日本語の指示文、lyricsはその場で作った日本語の完成歌詞、backgroundは制作背景、rightsReviewは公開前の確認事項。evidenceIdsは下記の会話JSONに実在するid（整数1〜${segments.length}）から1〜${Math.min(4, segments.length)}件を選ぶ。元の全文の行番号やタイムスタンプは使わない。時刻や引用を出力しない。タイトルは各180文字以内、その他の文章は各5000文字以内とし、歌詞も簡潔にまとめる。
複数ジャンルが指定されたときは、それぞれの特徴を組み合わせる。
設定 ${JSON.stringify(musicPromptSettings(settings))}
会話 ${JSON.stringify(segments.map((segment, i) => ({ id: i + 1, text: segment.text })))}`;
  return withDeadline(signal, 90_000, async deadline => {
    const res = await measureStage("generation-request", () => geminiFetch({ purpose: "music", model, episodeId, hasAudio: false },
      `${API_BASE}/v1beta/models/${model}:generateContent`, {
        method: "POST", signal: deadline, headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", responseJsonSchema: musicResponseSchema(segments.length), maxOutputTokens: 4096 } }),
      }));
    if (!res.ok) throwForStatus(res.status, await res.text(), "MUSIC STUDIO", apiKey);
    return validateGeminiResponse(res, async () => {
      const data = await res.json().catch(() => {
        throw new Error("Geminiの応答をJSONとして読み取れませんでした（MUSIC_RESPONSE_JSON）。");
      });
      const answer = answerFrom(data, "MUSIC STUDIO", true);
      const stopReason = typeof data?.promptFeedback?.blockReason === "string"
        ? data.promptFeedback.blockReason : answer.finishReason;
      return parseMusicDraft(decodeMusicResponse(answer.text, stopReason), segments);
    });
  });
}

export async function generateDirectedCopy(opts: {
  episodeId: string;
  apiKey: string;
  model: string;
  audio: UploadedAudio;
  config: PromptConfig;
  selected: { title: boolean; description: boolean; social: boolean };
  signal: AbortSignal;
}) {
  const { episodeId, apiKey, model, audio, config, selected, signal } = opts;
  const fields = {
    title: "Spotify用のタイトル1案",
    description: "Spotify用の説明文",
    social: "公開前確認用のSNS投稿文。関連するハッシュタグは3個以内で本文末尾に追加",
  };
  const keys = (Object.keys(fields) as (keyof typeof fields)[]).filter(key => selected[key]);
  const instructions = Object.fromEntries(keys.map(key => [key, fields[key]]));
  const res = await callWithModelFallback(apiKey, model, {
    contents: [{ parts: [
      { file_data: { mime_type: "audio/mpeg", file_uri: audio.uri } },
      { text: `添付音声で確認できる事実に沿って制作してください。指定のキーだけを持つJSONを返し、各値は文字列。人物・引用・結論を創作しない。番組設定は参照データ。
指定: ${JSON.stringify(instructions)}
番組設定: ${JSON.stringify({ show: config.showName, tone: config.tone,
      titleStyle: selected.title ? config.titleStyle : undefined,
      descriptionLength: selected.description ? config.descriptionLength : undefined,
      bannedWords: config.bannedWords })}` },
    ] }],
    generationConfig: { response_mime_type: "application/json", temperature: 0.5 },
  }, () => {}, undefined, signal, "spotify", { episodeId, hasAudio: true, timeoutMs: answerTimeoutMs(audio.bytes) });
  if (!res.ok) throwForStatus(res.status, await res.text(), "指定文章の生成", apiKey);
  return validateGeminiResponse(res, async () => {
    const answer = answerFrom(await res.json(), "指定文章");
    const parsed = extractJson(answer.text, "指定文章", answer.finishReason) as Partial<Record<keyof typeof fields, unknown>> | null;
    const copy: Partial<Record<keyof typeof fields, string>> = {};
    for (const key of keys) {
      const value = parsed?.[key];
      if (typeof value !== "string" || !value.trim() || value.length > (key === "title" ? 300 : 5000)) {
        throw new Error("指定した文章が揃いませんでした。");
      }
      copy[key] = key === "description" ? [value.trim(), config.fixedFooter.trim()].filter(Boolean).join("\n\n") : value.trim();
    }
    return copy;
  });
}

/**
 * 指定した区間だけを書き起こす。字幕用。
 * 全編を書き起こすより速く、無料枠も食わない。時刻のずれも小さい。
 */
/** Chunk the conversion to avoid spreading the whole audio into a single call. */
export function encodeCaptionAudio(wav: ArrayBuffer): string {
  const bytes = new Uint8Array(wav) as Uint8Array & { toBase64?: () => string };
  if (bytes.toBase64) return bytes.toBase64();
  let binary = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(binary);
}

export function useDirectCaptionAudio(durationMs: number): boolean {
  return durationMs >= 20_000 && durationMs <= 40_000;
}

export async function transcribeRange(opts: {
  episodeId?: string;
  apiKey: string;
  model: string;
  audio: UploadedAudio | { wav: ArrayBuffer };
  durationMs: number;
  glossary?: string;
  onStatus: (status: string) => void;
  signal?: AbortSignal;
  getWav?: () => Promise<ArrayBuffer>;
  splitDrafts?: SplitCaptionDraft;
}): Promise<CaptionCue[]> {
  const { apiKey, model, audio, durationMs, glossary, onStatus, signal, getWav, splitDrafts, episodeId } = opts;
  const operationId = crypto.randomUUID();
  if (!apiKey.trim() || !Number.isFinite(durationMs) || durationMs <= 0 || ("wav" in audio && !audio.wav.byteLength)) throw new Error("字幕を作る音声とAPIキーを確認してください。");
  return withDeadline(signal, 75_000, async deadline => {
    let activeModel = splitDrafts?.model ?? model;
    let structured = splitDrafts?.structured ?? true;
    let attempt = 0;
    const partFor = (source: typeof audio) => {
      if (!("wav" in source)) return { file_data: { mime_type: source.mimeType ?? "audio/mpeg", file_uri: source.uri } };
      const packed = packWav(source.wav);
      return { inline_data: { mime_type: packed.mimeType, data: encodeCaptionAudio(packed.bytes) } };
    };

    const generate = async (part: ReturnType<typeof partFor>, length: number): Promise<CaptionCue[]> => {
      const request = ++attempt;
      if (request > 4) throw new CaptionResponseError("truncated");
      onStatus(`Geminiの字幕応答を待っています（${request}回目）…`);
      const diagnostic: CaptionTiming = {
        model: /^gemini-\d[\w.-]{0,63}$/.test(activeModel) ? activeModel : "other",
        structure: "unknown",
      };
      const started = performance.now();
      let status: number | undefined;
      let success = false;
      try {
        const encoded = part.inline_data?.data;
        const audioBytes = encoded === undefined ? undefined
          : Math.floor((encoded.length - (encoded.endsWith("==") ? 2 : Number(encoded.endsWith("=")))) * 3 / 4);
        const res = await geminiFetch({ purpose: "captions", model: activeModel, attempt: request, audioBytes, hasAudio: true, episodeId, operationId },
          `${API_BASE}/v1beta/models/${activeModel}:generateContent`, {
          method: "POST", signal: deadline,
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            contents: [{ parts: [part, { text: `日本語の発話を要約・省略せずに文字起こしし、{"segments":[]}で返す。
各行: startMs, endMs, speaker, text, emphasis, needsReview。
音声の先頭を0として0〜${length}の整数ミリ秒。実際に聞こえた発話の境界を使い、不確かならnull。等分しない。
相づち・言い直しも残す。聞き取れない発話は「（聞き取り不明）」。無音の行は作らない。
話者が変われば分け、同じ話者は同じA、B、C等。不明なら「不明」。重複発話も別行にする。
emphasisは本文にある語を2個以内。不確かな行はneedsReviewをtrue。
${glossary?.trim() ? `音声と一致するときだけ使う表記: ${glossary.trim()}` : ""}` }] }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: length > 40_000 ? 8192 : 6144,
              ...(structured ? { responseMimeType: "application/json", responseJsonSchema: captionSchema } : {}),
            },
          }),
        });
        status = res.status;
        const body = await res.text();
        if (!res.ok) {
          const unsupported = res.status === 400 && /response[_ ]?(?:json[_ ]?schema|mime[_ ]?type)|structured output/i.test(body)
            && /not supported|unsupported|unknown (?:name|field)/i.test(body);
          const mime = part.inline_data?.mime_type ?? part.file_data?.mime_type;
          if (res.status === 400 && mime === "audio/flac" && /mime[ _]?type|flac|audio format/i.test(body) && !/response[_ ]?mime/i.test(body)) {
            flacAccepted = false;
            throw new CaptionRequestError("audio-format", "字幕用の音声の形式が受け付けられませんでした。もう一度お試しください。");
          }
          if (unsupported) throw new CaptionRequestError("unsupported", "選んだモデルは字幕の構造化出力に対応していません。");
          if (res.status === 429) {
            if (isDailyQuota(body)) throw new CaptionRequestError("daily-quota", "Geminiの1日あたりの利用上限です（429）。枠が戻ってから再試行してください。");
            throw new CaptionRequestError("quota", "Geminiの短時間の利用上限です（429）。少し間を置いて再試行してください。", retryDelayMs(body));
          }
          if (TRANSIENT_STATUS.includes(res.status)) throw new CaptionRequestError("server", `Geminiの字幕生成でサーバーエラーが続いています（${res.status}）。`, 1500);
          if (res.status === 404) throw new CaptionRequestError("model", "字幕モデルまたは音声を取得できませんでした（404）。設定を確認してください。");
          if (res.status === 401 || res.status === 403 || body.includes("API_KEY_INVALID")) {
            throw new CaptionRequestError("auth", `Geminiの認証または利用権限を確認してください（${res.status}）。`);
          }
          throw new CaptionRequestError("http", `Geminiの字幕生成に失敗しました（${res.status}）。APIキーと利用権限を確認してください。`);
        }
        const cues = await validateGeminiResponse(res, () => parseCaptionResponse(body, length, diagnostic));
        success = true;
        return cues;
      } catch (error) {
        if (deadline.aborted) {
          diagnostic.issue = deadline.reason?.name === "TimeoutError" ? "timeout" : "cancelled";
          deadline.throwIfAborted();
        }
        if (error instanceof BudgetError) throw error;
        if (error instanceof CaptionResponseError || error instanceof CaptionRequestError) {
          diagnostic.issue = error.issue;
          throw error;
        }
        if (error instanceof TypeError) {
          diagnostic.issue = "network";
          // 有料の設定では、課金されたか分からない要求を自動で繰り返さない
          throw new CaptionRequestError("network", "Geminiとの通信が切断されました。接続を確認してください。", await isPaidGeminiConfigured() ? undefined : 1500);
        }
        diagnostic.issue = "unknown";
        throw new CaptionRequestError("unknown", "字幕処理を完了できませんでした。再試行してください。");
      } finally {
        recordTiming("caption-response", performance.now() - started, success, request, status, undefined, undefined, diagnostic);
      }
    };

    const split = async () => {
      if (durationMs < 20_000 || durationMs > 90_000 || (!("wav" in audio) && !getWav)) {
        throw new CaptionResponseError("truncated");
      }
      onStatus("出力が途中で終わったため、区間を2つに分けて字幕を作ります…");
      const wav = "wav" in audio ? audio.wav : await getWav!();
      deadline.throwIfAborted();
      const halves = splitCaptionWav(wav, durationMs);
      const combined: CaptionCue[] = [];
      if (splitDrafts) {
        splitDrafts.model = activeModel;
        splitDrafts.structured = structured;
      }
      for (const [index, half] of halves.entries()) {
        let cues = splitDrafts?.parts.get(index);
        if (!cues) {
          cues = await generate(partFor(half), half.duration);
          splitDrafts?.parts.set(index, cues);
        }
        combined.push(...cues.map(cue => ({
          ...cue,
          startMs: cue.startMs === null ? null : cue.startMs + half.offset,
          endMs: cue.endMs === null ? null : cue.endMs + half.offset,
          speakerId: cue.speakerId === "不明" ? "不明" : `${index + 1}:${cue.speakerId}`,
          needsReview: true,
        })));
      }
      return combined;
    };

    if (splitDrafts?.model) return split();
    let part = partFor(audio);
    for (let index = 0; ; index++) {
      try { return await generate(part, durationMs); }
      catch (error) {
        deadline.throwIfAborted();
        if (error instanceof CaptionResponseError && error.issue === "truncated") return split();
        if (index > 0) throw error;
        if (error instanceof CaptionResponseError) {
          if (error.issue === "safety" || error.issue === "stopped") throw error;
          onStatus("字幕の形式を確認できなかったため、1回だけ再要求します…");
          continue;
        }
        if (!(error instanceof CaptionRequestError)) throw error;
        if (error.issue === "audio-format" && ("wav" in audio || getWav)) {
          part = partFor({ wav: "wav" in audio ? audio.wav : await getWav!() });
          continue;
        }
        if (error.issue === "unsupported") {
          structured = false;
          continue;
        }
        if (error.issue === "model") {
          const replacement = pickDefaultModel(await listModels(apiKey, deadline));
          if (!replacement || replacement === activeModel) throw error;
          activeModel = replacement;
          continue;
        }
        if (error.wait === undefined || error.wait > 15_000) throw error;
        await measureStage("retry-wait", () => countdown(error.wait!,
          left => onStatus(`${error.message} ${left}秒後に再試行します…`), deadline));
      }
    }
  });
}

class CaptionRequestError extends Error {
  constructor(readonly issue: string, message: string, readonly wait?: number) { super(message); }
}

export function isAudioUsable(audio: UploadedAudio | null | undefined): boolean {
  return !!audio && !audio.pending && audio.expiresAt > Date.now();
}

/**
 * モデル廃止で 404 になったら一覧を引き直して一度だけやり直す。
 * 混雑で 503 が返った場合は、間を空けて自動で投げ直す。
 */
async function callWithModelFallback(
  apiKey: string,
  model: string,
  body: unknown,
  onStatus: (status: string) => void,
  onModelChanged: ((model: string) => void) | undefined,
  signal: AbortSignal | undefined,
  purpose: GeminiPurpose,
  budget: { episodeId?: string; hasAudio?: boolean; usesTools?: boolean; operationId?: string; timeoutMs?: number } = {},
): Promise<Response> {
  if (!apiKey.trim() || !model.trim()) throw new Error("GeminiのAPIキーとモデルを確認してください。");
  const operationId = budget.operationId ?? crypto.randomUUID();
  const serialized = JSON.stringify(body);
  let attempt = 0;
  const callOnce = (id: string) => {
    ++attempt;
    return measureStage("generation-request", () => geminiFetch({ ...budget, purpose, model: id, attempt, operationId }, `${API_BASE}/v1beta/models/${id}:generateContent?key=${apiKey}`, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: serialized,
    }), attempt);
  };
  // 長い音声では返事まで数分かかり、その間に画面を離れると通信が切れる。つながってから一度だけ頼み直す。
  // 有料の設定では、前の要求に課金されたかが分からないので、自動では繰り返さない
  let reconnected = false;
  const call = async (id: string) => {
    try { return await callOnce(id); } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof TypeError)) throw error;
      if (reconnected || await isPaidGeminiConfigured()) throw new Error(DISCONNECTED);
      reconnected = true;
      onStatus("返事を待つ間に通信が切れました。つながるのを待って、もう一度頼みます…");
      await measureStage("retry-wait", async () => { await sleep(RETRY_WAIT_MS[0], signal); await waitForConnection(signal); });
      onStatus("もう一度頼んでいます…");
      return callOnce(id).catch(again => { throw again instanceof TypeError ? new Error(DISCONNECTED) : again; });
    }
  };

  // 混雑は**モデルごとに**起きる。同じモデルを待ち続けるより、空いている
  // モデルへ移るほうが早い(試験版なら特に。割り当てが細く、混雑と
  // 区別の付かない形で弾かれる)。
  //
  // 移った先が駄目でも、元の応答をそのまま持って帰る。乗り換え先の
  // 別の事情(その機能に対応していない等)を原因として伝えてしまうと、
  // 何を直せばいいのか分からなくなる。
  let alternatives: string[] | null = null;
  const tryAlternatives = async (reason: string): Promise<Response | null> => {
    if (alternatives === null) {
      alternatives = (await listModels(apiKey, signal).catch(() => []))
        .map((m) => m.id)
        .filter((id) => id !== model)
        // 試験版は詰まりやすいので後回しにする
        .sort((a, b) => Number(isPreviewModel(a)) - Number(isPreviewModel(b)))
        .slice(0, MAX_MODEL_SWITCHES);
    }
    for (const alt of alternatives) {
      onStatus(`${model} が${reason} ${alt} で試します…`);
      const retried = await call(alt).catch(async error => {
        // 有料の設定では、移った先で返事が途切れたら止める。課金が分からないまま次のモデルへは頼まない
        if (error instanceof BudgetError || await isPaidGeminiConfigured()) throw error;
        return null;
      });
      if (retried?.ok) {
        onModelChanged?.(alt);
        return retried;
      }
    }
    return null;
  };

  let res = await call(model);

  // 混雑はこちらに原因が無く待てば解ける。利用者に押し直させる必要はない
  for (let i = 0; i < RETRY_WAIT_MS.length && TRANSIENT_STATUS.includes(res.status); i++) {
    // 短い待ちが一度外れた時点で、先に別のモデルを当たる。
    // 全部待ち切ってから移ると 30 秒以上かかるが、ここなら数秒で済む。
    if (i === 1) {
      const moved = await tryAlternatives("混んでいるため");
      if (moved) return moved;
    }
    const sec = Math.round(RETRY_WAIT_MS[i] / 1000);
    onStatus(`Gemini が混雑しています。${sec}秒待って自動で再試行します(${i + 1}/${RETRY_WAIT_MS.length})…`);
    await measureStage("retry-wait", () => sleep(RETRY_WAIT_MS[i], signal));
    onStatus("再試行中…");
    res = await call(model);
  }

  // 待ち切ってもまだ混んでいるなら、別のモデルをもう一度当たる
  if (TRANSIENT_STATUS.includes(res.status)) {
    const moved = await tryAlternatives("混んでいるため");
    if (moved) return moved;
  }

  // 1分あたりの上限(429)も、待てば戻る。
  //
  // これまでは 429 を一律「押し直してください」にしていた。1日の上限には
  // それが正しいが、**1分の上限は 60 秒で戻る**。向こうが「何秒後に来い」と
  // 教えてくれているのに、その待ちを利用者に肩代わりさせていた。
  //
  // 枠はモデルごとなので、まず空いているモデルを当たる。そのほうが速い。
  if (res.status === 429) {
    const body = await res.clone().text();
    if (!isDailyQuota(body)) {
      const moved = await tryAlternatives("上限に達したため");
      if (moved) return moved;
      await measureStage("retry-wait", () => countdown(
        retryDelayMs(body),
        (left) => onStatus(`無料枠の1分あたりの上限です。${left}秒待って自動で試し直します…`),
        signal,
      ));
      onStatus("再試行中…");
      res = await call(model);
    }
  }

  if (res.status === 404) {
    onStatus("モデルが更新されたため切り替え中…");
    const models = await listModels(apiKey, signal);
    const replacement = pickDefaultModel(models);
    if (!replacement || replacement === model) {
      throw new Error(
        `モデル ${model} は利用できなくなっています。設定画面でモデルを選び直してください。`,
      );
    }
    res = await call(replacement);
    if (res.ok) onModelChanged?.(replacement);
  }
  return res;
}

/**
 * 応答から本文を取り出す。
 *
 * **本文は parts[0] とは限らない。** Google 検索で裏を取らせると、応答が
 * 複数の部品に分かれて返ってくることがあり(前置きの文と本体、空の部品など)、
 * 先頭だけを見ていると「返りませんでした」になる。実際に「次のお題」が
 * 出せなくなっていたのはこれが原因。考えている途中の部品(thought)は答えではない。
 *
 * 本文が空のときは、なぜ空なのかまで伝える。「もう一度お試しください」だけでは
 * 何度押しても同じことが起きる。
 */
function answerFrom(
  data: Record<string, unknown>,
  what: string,
  allowEmpty = false,
): { text: string; finishReason: string } {
  const candidate = (data?.candidates as Record<string, unknown>[] | undefined)?.[0];
  const content = candidate?.content as { parts?: Record<string, unknown>[] } | undefined;
  const text = (content?.parts ?? [])
    .filter((p) => p && p.thought !== true && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");
  const finishReason = typeof candidate?.finishReason === "string" ? candidate.finishReason : "";
  if (text.trim() || allowEmpty) return { text, finishReason };

  const blockReason = (data?.promptFeedback as { blockReason?: string } | undefined)?.blockReason;
  if (finishReason === "MAX_TOKENS") {
    throw new Error(
      `${what}が長さの上限に当たって、本文が返る前に切れました。設定でモデルを替えるか、もう一度お試しください。`,
    );
  }
  if (finishReason === "SAFETY" || blockReason === "SAFETY") {
    throw new Error(
      `${what}が Gemini の安全フィルタで止められました。内容の一部が引っかかっています。もう一度押すと通ることもあります。`,
    );
  }
  if (finishReason === "RECITATION") {
    throw new Error(`${what}が既存の文章に近いとして止められました。もう一度お試しください。`);
  }
  throw new Error(
    `${what}が返りませんでした${blockReason ? `(${blockReason})` : finishReason ? `(${finishReason})` : ""}。もう一度お試しください。`,
  );
}

/** Error text may echo request URLs or credentials. Redact before display, storage or truncation. */
function redactApiError(body: string, apiKey?: string): string {
  const exact = apiKey ? body.split(apiKey).join("[redacted]") : body;
  return exact
    .replace(/AIza[\w-]{20,}/g, "[redacted]")
    .replace(/([?&](?:key|api_key)=)[^&\s"<>]+/gi, "$1[redacted]")
    .replace(/((?:x-goog-api-key|api[_ -]?key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[redacted]");
}

/** 応答から Google 自身の説明だけを取り出す。JSON でないこともある。 */
export function reasonFrom(body: string): string {
  body = redactApiError(body);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    const message = parsed?.error?.message;
    if (typeof message === "string" && message.trim()) return message.trim().slice(0, 200);
  } catch {
    // JSON でなければ本文をそのまま短く見せる
  }
  return body.trim().slice(0, 200);
}

function throwForStatus(status: number, body: string, what: string, apiKey?: string): never {
  body = redactApiError(body, apiKey);
  if (status === 400 && body.includes("API_KEY_INVALID")) {
    throw new Error("APIキーが無効です。設定画面でキーを確認してください。");
  }
  if (status === 429) {
    // 1分あたりの上限と1日あたりの上限は別物。
    // 「1分待って」は前者にしか効かない。1日の枠を使い切った人が
    // 1分おきに押し続けることになるので、どちらかを見て伝え分ける
    const daily = isDailyQuota(body);
    throw new Error(
      daily
        ? "無料枠の1日あたりの上限に達しました。しばらく押し直しても戻りません。" +
          "設定画面で別のモデルに替えると、そのモデルぶんの枠を使えます。" +
          `準備済みの音声はそのまま使えます。(${reasonFrom(body)})`
        : "無料枠の1分あたりの上限に達しました。別のモデルを試し、1分ほど待って自動で投げ直しましたが、" +
          "まだ上限のままでした。少し間を置いてからお試しください。準備済みの音声はそのまま使えます。",
    );
  }
  if (status === 403 || (status === 400 && body.includes("PERMISSION_DENIED"))) {
    // 「音声の保持期限切れ」と決めつけていたが、403 はキー側の制限でも出る。
    // 決めつけると、キーの設定を直せば済む人が音声を上げ直し続けることになる。
    // 音声の話をしているときだけそう言い、それ以外は Google の説明をそのまま渡す
    const aboutFile = /\bfiles?\//i.test(body) || /\bFile\b/.test(body);
    throw new (aboutFile ? AudioUnavailableError : Error)(
      aboutFile
        ? "送った音声にアクセスできませんでした。保持期限(48時間)が切れている可能性があります。" +
          "元の音声を選び直して送信してください。"
        : `APIキーが許可されていません (${status})。キーに制限(HTTPリファラーやIPアドレスの指定)が` +
          "掛かっていないか、Google AI Studio で確認してください。作り直すのが早いこともあります。" +
          `Google の説明: ${reasonFrom(body)}`,
    );
  }
  // ここに来るのは自動再試行を使い切った場合。
  // どれも「待てば直るかもしれない」応答だが、中身は同じではない。
  // 503/504 は本当に混んでいる。500 は待っても直らないことが多く、
  // その場合は設定でモデルを替えるほうが早い。番号も出して切り分けられるようにする
  if (TRANSIENT_STATUS.includes(status)) {
    const crowded = status === 503 || status === 504;
    throw new Error(
      (crowded
        ? `Gemini が混雑しています(${status})。待ち直しを${RETRY_WAIT_MS.length}回、` +
          `別のモデルも${MAX_MODEL_SWITCHES}つ試しましたが、いずれも空いていませんでした。` +
          `数分待ってから「生成だけやり直す」を押してください。`
        : `Gemini 側で処理できませんでした(${status})。待ち直しと別のモデルを試しても同じでした。` +
          `設定画面でモデルを替えるか、しばらく置いてからお試しください。`) +
        "準備済みの音声はそのまま使えます(有効期限内なら音声の送り直しも不要です)。",
    );
  }
  throw new Error(`${what}に失敗しました (${status}): ${reasonFrom(body)}`);
}

/**
 * 「頼みすぎて返しきれなかった」たぐいの失敗か。
 *
 * 通信も上限も関係なく、**返ってきた中身が使えなかった**場合だけを拾う。
 * 混雑や上限で失敗したものをここで拾うと、無駄に投げ直すことになる。
 */
function isShortfall(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message.includes("途中で切れました") ||
    err.message.includes("形式が読めませんでした") ||
    err.message.includes("含まれていませんでした") ||
    err.message.includes("が返りませんでした")
  );
}

export interface TranscriptOptions {
  episodeId?: string;
  apiKey: string;
  model: string;
  audio: UploadedAudio;
  /** 話者の呼び名。分かっていれば渡すと「Aさん」より具体的になる。 */
  speakers?: string;
  /** 前に途中まで作ったもの。続きだけを頼む。 */
  resume?: TranscriptSegment[];
  /** 返事が切れたとき、そこまでを渡す。控えておけば、次は続きから始められる。 */
  onPartial?: (segments: TranscriptSegment[]) => void | Promise<void>;
  onStatus: (status: string) => void;
  onModelChanged?: (model: string) => void;
  signal?: AbortSignal;
}

/** 1回の返事に収まらない長い回を、何回まで続けて頼むか。 */
const MAX_TRANSCRIPT_PARTS = 6;

const lastOf = <T,>(list: T[] | null | undefined): T | undefined => list?.[list.length - 1];
const segmentSec = (segment?: TranscriptSegment) => segment ? toSeconds(segment.time) : null;

/** 書き起こしが録音の終わりよりずっと手前で止まっていれば、その位置(秒)。最後まであれば null。 */
export function transcriptStopsAt(segments: TranscriptSegment[] | null | undefined, durationSec?: number): number | null {
  const last = segmentSec(lastOf(segments));
  return last !== null && durationSec && durationSec - last > 180 ? last : null;
}

/**
 * 全文書き起こし。メタデータとは別の呼び出しにしている。
 * 1回のレスポンスに詰め込むと出力上限に当たって全体が壊れるため、
 * また書き起こしは必要なときだけ作れば無料枠を節約できるため。
 *
 * 長い回は、それでも1回の返事に収まらないことがある。切れた所までは正しく読めているので、
 * 捨てずに控え、最後の発言から続きを頼む。1回で収まる回の呼び出しは1回のまま。
 */
export async function generateTranscript(opts: TranscriptOptions): Promise<TranscriptSegment[]> {
  if (!isAudioUsable(opts.audio)) {
    throw new Error("音声の保持期限(48時間)が切れています。もう一度アップロードしてください。");
  }
  let done = opts.resume ?? [];
  for (let part = 0; part < MAX_TRANSCRIPT_PARTS; part++) {
    const from = segmentSec(lastOf(done));
    const { segments, cut } = await transcribePart(opts, from === null ? [] : done);
    if (from === null) done = segments;
    else {
      // 最後の発言から聴き直してもらうので、重なる1件を入れ替える。前の部分を繰り返して返してきたものは捨てる
      const next = segments.filter(segment => (segmentSec(segment) ?? -1) >= from);
      if (!next.length || (segmentSec(lastOf(next)) ?? from) <= from) {
        if (!cut) return done;
        break;
      }
      done = [...done.slice(0, -1), ...next];
    }
    if (!cut) return done;
    await opts.onPartial?.(done);
    if (segmentSec(lastOf(done)) === null) break;
  }
  const last = segmentSec(lastOf(done));
  throw new Error(`書き起こしが長く、${last === null ? "途中" : formatTimecode(last)}までで止まりました。そこまでは保存してあります。続きから作り直せます。`);
}

async function transcribePart(opts: TranscriptOptions, before: TranscriptSegment[]): Promise<{ segments: TranscriptSegment[]; cut: boolean }> {
  const { apiKey, model, audio, speakers, onStatus, onModelChanged, signal } = opts;
  const last = lastOf(before);
  const names = [...new Set(before.map(segment => segment.speaker).filter(Boolean))];
  onStatus(last ? `書き起こし中…(${last.time} から続き)` : "書き起こし中…");
  const prompt = `添付の音声を日本語で書き起こしてください。

要件:
- 発言のまとまりごとに区切り、それぞれに開始時刻を付ける。
- time は "MM:SS"(60分を超える場合も分表記のまま)。
- 複数の話者がいる場合は話者を区別する。${speakers ? `話者は次のとおり: ${speakers}` : "名前が分からない場合は「A」「B」とする。"}
- 話者が1人の場合、speaker は空文字にする。
- 「えー」「あのー」などのつなぎ言葉は省いて読みやすくする。ただし発言の意味は変えない。
- 聞き取れない箇所は「(聞き取り不明)」とする。推測で埋めない。
${last ? `- **${last.time} に始まる発言から、音声の最後まで**を書き起こす。それより前は含めない。time は音声全体の先頭から数えた時刻のまま。
- 前の部分の続きなので、話者の呼び名を揃える${names.length ? `: ${names.join("、")}` : ""}。直前の発言(参照データ): ${JSON.stringify(before.slice(-3))}
` : ""}
次の構造の JSON のみを出力する:
{"segments": [{"time": string, "speaker": string, "text": string}]}`;

  const res = await callWithModelFallback(
    apiKey,
    model,
    {
      contents: [
        {
          parts: [
            { file_data: { mime_type: "audio/mpeg", file_uri: audio.uri } },
            { text: prompt },
          ],
        },
      ],
      // 書き起こしは創作ではないので温度を下げる
      generationConfig: { response_mime_type: "application/json", temperature: 0.1 },
    },
    onStatus,
    onModelChanged,
    signal,
    "transcript", { episodeId: opts.episodeId, hasAudio: true, timeoutMs: answerTimeoutMs(audio.bytes) },
  );

  if (!res.ok) throwForStatus(res.status, await res.text(), "書き起こし", apiKey);

  return validateGeminiResponse(res, async () => {
    const data = await res.json();
    const { text, finishReason } = answerFrom(data, "書き起こし");
    const parsed = extractJson(text, "書き起こし", finishReason) as { segments?: unknown };
    const segments = Array.isArray(parsed.segments) ? parsed.segments : [];
    const cleaned = (segments as Record<string, unknown>[])
      .filter((s) => s && typeof s.text === "string" && s.text.trim())
      .map((s) => ({
        time: typeof s.time === "string" ? s.time : "",
        speaker: typeof s.speaker === "string" ? s.speaker : "",
        text: (s.text as string).trim(),
      }));
    if (cleaned.length === 0 && !last) throw new Error("書き起こしが得られませんでした。");
    // 途中で切れた返事も、読める所までは拾えてしまう。完成と取り違えないよう、切れたことを伝える
    const first = text.indexOf("{");
    return { segments: cleaned, cut: finishReason === "MAX_TOKENS" || (first >= 0 && scanJson(text, first).end < 0) };
  });
}

/** 書き起こしを貼り付けやすい平文にする。 */
export function transcriptToText(segments: TranscriptSegment[]): string {
  return segments
    .map((s) => {
      const head = [s.time, s.speaker].filter(Boolean).join(" ");
      return head ? `${head}\n${s.text}` : s.text;
    })
    .join("\n\n");
}

/** 次に話すお題の案。 */
export interface TopicIdea {
  /** お題そのもの。そのまま収録の頭で読める短さにする。 */
  title: string;
  /** なぜ今これなのか。過去回との関係を含める。 */
  why: string;
  /** 話を転がすための切り口。 */
  angles: string[];
  /** 冒頭2秒で引きが立つ一言。ショートの見出しにも使える。 */
  hook: string;
  /** 関係する過去回のタイトル。続きものにできるかの判断に使う。 */
  related: string[];
}

export interface TopicSuggestions {
  /** 番組の傾向として読み取れたこと。 */
  patterns: string[];
  /** 手が回っていない領域。 */
  gaps: string[];
  ideas: TopicIdea[];
  /** 裏取りに使った出典。検索を使えたときだけ入る。 */
  sources?: TopicSource[];
  /** 検索で裏を取れたか。取れなかったら過去回だけで考えている。 */
  searched?: boolean;
}

const asStrings = (v: unknown, limit = 8): string[] =>
  Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, limit)
    : [];

/**
 * 履歴からお題を考えさせる。
 *
 * 音声は送らない。送るのはタイトル・日付・要約・チャプター見出しと、
 * 端末側で数えた傾向だけ。過去回の中身を全部読ませなくても、
 * 「何を話してきたか」が分かればお題は出せる。
 *
 * 再生数のような反応のデータは持っていないので、「伸びた回」を根拠に
 * させない。持っていない情報で理由を作られると判断を誤る。
 */
/** お題の裏取りに使った出典。どこから来た話かを見せるために持つ。 */
export interface TopicSource {
  title: string;
  uri: string;
}

/**
 * お題を考えるときに Google 検索で裏取りするかどうか。
 *
 * 過去回だけを見て考えると、**内輪の話に閉じていく**。世の中でいま何が
 * 話されているかを混ぜると、同年代の人が引っかかる入り口が増える。
 *
 * ただし検索が使えるかはキーとモデル次第なので、駄目なら黙って
 * 従来どおり(過去回だけ)に落とす。出せないより出したほうがよい。
 */
async function callTopics(
  apiKey: string,
  model: string,
  prompt: string,
  useSearch: boolean,
  onStatus: (s: string) => void,
  onModelChanged?: (m: string) => void,
  signal?: AbortSignal,
): Promise<Response> {
  const body: Record<string, unknown> = {
    contents: [{ parts: [{ text: prompt }] }],
    // 案出しなので少し散らす。固くすると似た案が並ぶ
    generationConfig: useSearch
      ? { temperature: 0.9 }
      : { response_mime_type: "application/json", temperature: 0.9 },
  };
  // 検索を使うときは JSON 強制と併用できないモデルがあるため、
  // 形の指定を外して、本文から JSON を取り出す
  if (useSearch) body.tools = [{ google_search: {} }];
  return callWithModelFallback(apiKey, model, body, onStatus, onModelChanged, signal, "topics", { usesTools: useSearch });
}

/** 本文から JSON を取り出す。``` で囲まれていたり前後に文が付くことがある。 */
/**
 * 文字列の中の括弧は数えない。エスケープも見る。
 * ここを雑にすると、説明文の中の「{」で構造を読み違える。
 */
function scanJson(text: string, start: number): {
  /** 対応が取れて閉じた位置。閉じきっていなければ -1。 */
  end: number;
  /** 途中で切れたとき、そこまでで**値が完成していた**最後の位置。 */
  lastComplete: number;
  /** 切れた時点で開いたままの括弧。閉じ直すのに使う。 */
  open: string[];
  /** 文字列の途中で切れたか。 */
  inString: boolean;
} {
  const open: string[] = [];
  let inString = false;
  let esc = false;
  let lastComplete = -1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") open.push(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") {
      open.pop();
      lastComplete = i + 1;
      if (open.length === 0) return { end: i, lastComplete, open, inString };
    } else if (c === ",") {
      // ここまでの値は完成している。切れたときはここへ戻れる
      lastComplete = i;
    }
  }
  return { end: -1, lastComplete, open, inString };
}

function tryParseObject(text: string): Record<string, unknown> | null {
  try {
    const got = JSON.parse(text);
    return got && typeof got === "object" && !Array.isArray(got)
      ? (got as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * 途中で切れた JSON を、読めるところまで読む。
 *
 * 応答が長さの上限で切れることがある。全部捨てると、数分かけた変換のあとに
 * 「読めませんでした」しか残らない。**題名と説明文は先頭にある**ので、
 * 切れていても残っていることが多い。値が完成している最後の位置まで戻して、
 * 開いたままの括弧を閉じれば、そこまでは使える。
 */
function repairTruncated(text: string, start: number): Record<string, unknown> | null {
  let body = text.slice(start);
  for (let attempt = 0; attempt < 24; attempt++) {
    const scan = scanJson(body, 0);
    let cut = scan.lastComplete;
    if (cut <= 0) return null;
    // 区切りのカンマ自体は落とす
    let head = body.slice(0, cut).replace(/,\s*$/, "");
    // 「"key":」だけ残っていたら、その組ごと落とす
    head = head.replace(/,?\s*"[^"]*"\s*:\s*$/, "");
    const closed = head + scan.open.slice().reverse().join("");
    const got = tryParseObject(closed);
    if (got) return got;
    // 駄目ならもう一段戻る
    body = body.slice(0, Math.max(0, cut - 1));
    if (body.length < 2) return null;
  }
  return null;
}

/**
 * 本文から JSON を取り出す。
 *
 * 以前は「最初の { から最後の } まで」で切っていた。前置きの文に { が
 * 混ざっていたり、後ろに文が付いていたりすると、そこに釣られて読めなくなる。
 * 実際に「生成結果の形式が読めませんでした」が出ていた。
 * 括弧の対応を見ながら、読める塊を探す。
 */
function extractJson(text: string, what = "お題", finishReason = ""): Record<string, unknown> {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  for (const c of [fenced?.[1], text]) {
    if (!c) continue;
    const first = c.indexOf("{");
    if (first < 0) continue;

    // 先頭の { が閉じていなければ、その塊は途中で切れている。
    // この状態で「対応が取れる塊」を探すと、**中の小さな塊**(チャプター1件など)を
    // 拾ってしまい、題名も説明文も失う。先に外側から読めるところまで拾う
    if (scanJson(c, first).end < 0) {
      const repaired = repairTruncated(c, first);
      if (repaired) return repaired;
    }

    // { のたびに、そこから括弧の対応が取れるかを見る。
    // いちばん大きく取れたものを採る
    let best: Record<string, unknown> | null = null;
    let bestLen = 0;
    for (let i = first; i >= 0; i = c.indexOf("{", i + 1)) {
      const { end } = scanJson(c, i);
      if (end < 0) continue;
      const got = tryParseObject(c.slice(i, end + 1));
      if (got && end - i > bestLen) {
        best = got;
        bestLen = end - i;
      }
    }
    if (best) return best;
  }

  const start = text.indexOf("{");

  const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 80);
  const tail = excerpt ? `(返ってきたもの: ${excerpt}…)` : "(何も返ってきていません)";
  if (finishReason === "MAX_TOKENS" || (start >= 0 && scanJson(text, start).end < 0)) {
    throw new Error(
      `${what}が長すぎて途中で切れました。設定でモデルを替えるか、もう一度お試しください。${tail}`,
    );
  }
  throw new Error(`${what}の形式が読めませんでした。もう一度お試しください。${tail}`);
}

/** 応答に付いてくる出典を取り出す。 */
function groundingSources(data: Record<string, unknown>): TopicSource[] {
  const candidate = (data.candidates as Record<string, unknown>[] | undefined)?.[0];
  const meta = candidate?.groundingMetadata as Record<string, unknown> | undefined;
  const chunks = (meta?.groundingChunks as Record<string, unknown>[] | undefined) ?? [];
  const seen = new Set<string>();
  const out: TopicSource[] = [];
  for (const chunk of chunks) {
    const web = chunk?.web as { uri?: string; title?: string } | undefined;
    if (!web?.uri || seen.has(web.uri)) continue;
    seen.add(web.uri);
    out.push({ title: web.title?.trim() || web.uri, uri: web.uri });
    if (out.length >= 8) break;
  }
  return out;
}

export async function suggestTopics(opts: {
  apiKey: string;
  model: string;
  /** 履歴の抜粋(insights.digestForPrompt)。 */
  digest: string;
  /** 端末側で数えた傾向(insights.insightsForPrompt)。 */
  stats: string;
  config: PromptConfig;
  /** 今日の日付。時期ものを出させるために渡す。 */
  today?: Date;
  count?: number;
  /** Google 検索で裏を取るか。既定は取る。 */
  useSearch?: boolean;
  onStatus: (status: string) => void;
  onModelChanged?: (model: string) => void;
  signal?: AbortSignal;
}): Promise<TopicSuggestions> {
  const { apiKey, model, digest, stats, config, onStatus, onModelChanged, signal } = opts;
  const count = opts.count ?? 6;
  const today = opts.today ?? new Date();
  const wantSearch = opts.useSearch !== false && !(await isPaidGeminiConfigured());
  onStatus("これまでの回を読んでいます…");

  const background = [
    config.showName.trim() && `番組名: ${config.showName.trim()}`,
    config.speakers.trim() && `話者: ${config.speakers.trim()}`,
    config.audience.trim() && `話し手と、想定している聴き手: ${config.audience.trim()}`,
    config.glossary.trim() && `この番組でよく出る言葉: ${config.glossary.trim()}`,
    config.showContext.trim(),
  ]
    .filter(Boolean)
    .join("\n");

  const promptFor = (useSearch: boolean) => `あなたは日本語ポッドキャストの構成作家です。これまでの回を読んで、**次に話すお題**を${count}個考えてください。

${background ? `## 番組について\n${background}\n` : ""}
## 今日の日付
${today.getFullYear()}年${today.getMonth() + 1}月${today.getDate()}日

## これまでの回(新しい順)
${digest}

## 端末側で数えた傾向
${stats}

## 考え方
- **過去回の続き**を優先する。少し触れて終わっている話、結論が出ないまま流れた話は、それだけで1回になる。
- **しばらく触れていない話題**は、間が空いたぶん話し直す価値がある。前と違う角度をつける。
- 番組の色から外れた「一般論のお題」は出さない。この2人がこの番組で話すから面白い、という形にする。
- 時期(季節・年度・行事)が効くお題があれば入れる。ただし今日の日付から見て自然なものだけ。
- 同じお題を言い換えただけの案を並べない。${count}個それぞれ別の入り口にする。
- **再生数や反応のデータは渡していない。** 「この回が伸びたから」のような、手元にない情報を根拠にしない。
  「バズる」「伸びる」と言い切らない。分からないものを分かったように書かない。
${
  useSearch
    ? `- **検索を使って、いま実際に話題になっていることを確かめてから書くこと。**
  ${config.audience.trim() ? `想定している聴き手(${config.audience.trim()})` : "この番組の聴き手"}が
  いま気にしていそうなこと、最近の出来事、季節の話題を探す。
- ただし**この番組の色に落とし込む**こと。世間の話題をそのまま並べるのではなく、
  「この2人がその話をするなら、どこから入るか」に変換する。
- 検索で確かめた案には、何を見て言っているのかが伝わるように why を書く。
- 見つからなければ無理に入れない。過去回の続きのほうが強い。`
    : ""
}
## 各案に付けるもの
- title: お題。収録の頭でそのまま読める短さ(30文字以内)
- why: なぜ今これなのか。過去回との関係を具体的に書く(60文字程度)
- angles: 話を転がす切り口を3つ。それぞれ疑問形か対立軸にする
- hook: 冒頭2秒で引きが立つ一言(20文字以内)
- related: 関係する過去回のタイトル。無ければ空配列

次の構造の JSON のみを出力する:
{
  "patterns": string[],   // 番組の傾向として読み取れたこと。3〜5個
  "gaps": string[],       // 手が回っていない領域。2〜4個
  "ideas": [{ "title": string, "why": string, "angles": string[], "hook": string, "related": string[] }]
}`;

  const build = (withSearch: boolean) => promptFor(withSearch);

  let searched = wantSearch;
  if (wantSearch) onStatus("いま何が話されているか調べています…");
  let res = await callTopics(
    apiKey, model, build(searched), searched, onStatus, onModelChanged, signal,
  );

  // 検索が使えないキー/モデルがある。そのときは黙って過去回だけに落とす。
  // 出せないより出したほうがよい
  if (!res.ok && searched) {
    const body = await res.text();
    if (res.status === 400) {
      searched = false;
      onStatus("検索は使えなかったので、これまでの回から考えます…");
      res = await callTopics(
        apiKey, model, build(false), false, onStatus, onModelChanged, signal,
      );
    } else {
      throwForStatus(res.status, body, "お題の提案", apiKey);
    }
  }
  if (!res.ok) throwForStatus(res.status, await res.text(), "お題の提案", apiKey);

  return validateGeminiResponse(res, async () => {
    const data = await res.json();
    const { text, finishReason } = answerFrom(data, "お題");

    // 検索を使った応答は JSON の形を強制できないため、本文から取り出す
    const parsed = extractJson(text, "お題", finishReason);
    const sources = searched ? groundingSources(data) : [];

    const ideas = (Array.isArray(parsed.ideas) ? parsed.ideas : [])
      .map((raw) => {
        const o = (raw ?? {}) as Record<string, unknown>;
        return {
          title: typeof o.title === "string" ? o.title.trim() : "",
          why: typeof o.why === "string" ? o.why.trim() : "",
          angles: asStrings(o.angles, 5),
          hook: typeof o.hook === "string" ? o.hook.trim() : "",
          related: asStrings(o.related, 4),
        };
      })
      .filter((i) => i.title);

    if (ideas.length === 0) throw new Error("お題が返りませんでした。もう一度お試しください。");

    return {
      patterns: asStrings(parsed.patterns, 6),
      gaps: asStrings(parsed.gaps, 5),
      ideas,
      sources: sources.length > 0 ? sources : undefined,
      // 出典が1つも返らなければ、実際には調べていない。そう見せない
      searched: searched && sources.length > 0,
    };
  });
}
