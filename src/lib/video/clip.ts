import { measureStage, recordTiming } from "../timing";
import { samplesOnSourceClock } from "../audio/sourceClock";
import { detectActivity, displayCueAt, type DisplayCue } from "./captionAlignment";
// 切り抜きの縦型動画を端末内で書き出す。
//
// ポッドキャストが伸びない一番の理由は「聴くまで中身が分からない」こと。
// 30〜60秒の縦型動画は、音声を聴かない人にも中身が届く唯一の入り口なので、
// ここだけは手数をかける価値がある。
//
// 変換と同じく端末内で完結させる。動画をどこかへ送る必要は無いし、
// 60分の音声から60秒を切り出すだけなので、必要な計算量も小さい。
//
// 書き出しは mediabunny(既に入力のデコードで使っている)の Output でまとめる。
// 第一希望は H.264 + AAC の MP4。Instagram と TikTok はこれしか受け付けない。

import {
  ALL_FORMATS,
  VideoSampleSink,
  type VideoSample,
  AudioBufferSource,
  BlobSource,
  BufferTarget,
  CanvasSource,
  Input,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  WebMOutputFormat,
  getFirstEncodableAudioCodec,
  getFirstEncodableVideoCodec,
} from "mediabunny";
import { chooseClipCapability, type ClipCapability } from "./capability";
export type { ClipCapability } from "./capability";
import { retroVideo, snsVideo, shortHeight, type ShortResolution } from "./profiles";
import type { TranscriptSegment } from "../gemini";
import { parseTimestamp } from "../id3";
import { wrapJapanese } from "../image";

/** 縦型ショートの標準寸法。TikTok / Reels / Shorts すべてこれで通る。 */
export const CLIP_WIDTH = 1080;
export const CLIP_HEIGHT = 1920;
function clipProfile(resolution: ShortResolution) {
  return resolution === "sns" ? snsVideo.short : resolution === 360 ? retroVideo.short
    : { width: resolution, height: shortHeight(resolution), fps: 30, bitrate: QUALITY_HIGH };
}
const CLIP_AUDIO_RATE = 48_000;
const CLIP_AUDIO_BITRATE = 128_000;

const FONT_STACK = `-apple-system, BlinkMacSystemFont, "Hiragino Sans", "Noto Sans JP", sans-serif`;

export interface ClipOptions {
  /** The selected recording is the sole source of audio. */
  recording: Blob;
  /** Draw frames from that same recording when it is a decodable video. */
  useVideo?: boolean;
  logo?: CanvasImageSource;
  startSec: number;
  endSec: number;
  /** 画面上部に大きく出す見出し。 */
  hook: string;
  episodeNumber?: string;
  showName: string;
  accent: string;
  /** 背景に敷く画像(取り込んだ写真)。無ければ暗い単色。 */
  background?: CanvasImageSource & { width: number; height: number };
  /** Already aligned to the clip clock by the shared editor. */
  captionCues?: DisplayCue[];
  onProgress?: (fraction: number) => void;
  /** 映像が端末で復号できず、単色の背景で作ることになったときに呼ばれる。 */
  onVideoUnusable?: () => void;
  signal?: AbortSignal;
  /** 事前に調べたコーデック。省くとこの場で調べる。 */
  capability?: ClipCapability;
  resolution?: ShortResolution;
}

/**
 * この端末で使えるコーデックを決める。
 *
 * SNS 投稿向けの H.264 + AAC を優先し、端末が対応しなければ WebM を選ぶ。
 * 実際の書き出しと同じ解像度・ビットレート・音声サンプルレートで確認する。
 */
export async function detectCapability(resolution: ShortResolution = "sns"): Promise<ClipCapability | null> {
  if (typeof VideoEncoder === "undefined" || typeof AudioEncoder === "undefined") return null;
  try {
    const { width, height, bitrate } = clipProfile(resolution);
    return await chooseClipCapability(
      codecs => getFirstEncodableVideoCodec(codecs, { width, height, bitrate }),
      codecs => getFirstEncodableAudioCodec(codecs, { sampleRate: CLIP_AUDIO_RATE, bitrate: CLIP_AUDIO_BITRATE }),
    );
  } catch {
    return null;
  }
}

/** 日本語の話速の目安。字幕の表示時間を見積もるために使う。 */
const SPEECH_CHARS_PER_SEC = 7;
/** 1枚の字幕に載せる文字数の上限。これを超えたら分割する。 */
const CAPTION_MAX_CHARS = 20;
/** 分割した字幕の最小文字数。これを下回る端切れは前の行に戻す。 */
const CAPTION_MIN_CHARS = 6;
/** 字幕を実際の発話開始へ寄せる許容範囲。AI の時刻はこの程度ずれる。 */
const SNAP_TOLERANCE_SEC = 1.2;
/**
 * 吸着先を採用する条件。文字数から引いた基準線とこれ以上食い違うなら、
 * 1つ隣の発話に飛んだとみなして捨てる。
 */
const ANCHOR_AGREE_SEC = 1.0;
/** 声が止まってからこれだけ経ったら字幕を消す。出しっぱなしにしない。 */
const CAPTION_TAIL_SEC = 0.4;
/**
 * 「声が止まった」とみなすのに必要な無音の長さ。
 * 単語の切れ目や促音でも音量は一瞬落ちるため、短い谷で消すと
 * 文の途中で字幕が消える(実際に書き出して確認した)。
 */
const MIN_SILENCE_SEC = 0.45;
/** 1枚の字幕を出し続ける上限。 */
const CAPTION_MAX_SEC = 6;

/** 字幕を「開始秒つきの行」に均す。時刻が読めないものは捨てる。 */
interface Caption {
  atSec: number;
  /** 消す時刻。声が止まったところで消えるようにする。 */
  endSec: number;
  text: string;
  speaker?: string;
  speakerColor?: string;
  emphasis?: string[];
}

function toCaptions(transcript: TranscriptSegment[] | null | undefined) {
  if (!transcript) return [];
  return transcript
    .map((s) => ({ atSec: (parseTimestamp(s.time) ?? -1) / 1000, text: s.text, speaker: s.speaker, emphasis: s.emphasis }))
    .filter((c) => c.atSec >= 0 && c.text)
    .sort((a, b) => a.atSec - b.atSec);
}

/** 行末に来ると自然な助詞・助動詞。ここで切ると読みやすい。 */
const TAIL_PARTICLES = "はがのにをでともへやかねよなさばら";
/** 行頭に置いてはいけない字(禁則)。 */
const NO_LEAD = "、。,.・!?！？)）]｝」』】〉》ー〜…ゝ々ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ";
/** 行末に置いてはいけない字(開き括弧)。 */
const NO_TRAIL = "（(「『【〈《[｛";

/**
 * 切れ目としての良さ。大きいほど自然な位置で切れる。
 * i は「i 文字目までを1枚に載せる」という切り位置。
 */
function breakScore(text: string, i: number): number {
  const prev = text[i - 1] ?? "";
  const next = text[i] ?? "";
  if (NO_LEAD.includes(next) || NO_TRAIL.includes(prev)) return -1;
  if ("。！？!?".includes(prev)) return 100;
  if ("、,".includes(prev)) return 80;
  // 助詞の直後。「〜という/ことです」のような不自然な分断を避ける
  if (TAIL_PARTICLES.includes(prev)) return 60;
  // 漢字→ひらがな のような字種の変わり目は語の切れ目であることが多い
  const kanji = (c: string) => /[一-鿿]/.test(c);
  const kana = (c: string) => /[぀-ゟ]/.test(c);
  if (kana(prev) && kanji(next)) return 40;
  return 10;
}

/**
 * 長い一文はそのままだと画面に入りきらないので分割する。
 *
 * 単純に文字数で切ると「〜という/ことです」のように語の途中で切れて、
 * 読み手がつっかえる。句点 → 読点 → 助詞の直後 → 字種の変わり目 の順に
 * 自然な切れ目を探し、最後に短すぎる端切れを前の行へ戻す。
 */
export function splitCaption(text: string): string[] {
  const src = text.trim();
  if (src.length <= CAPTION_MAX_CHARS) return src ? [src] : [];

  const parts: string[] = [];
  let from = 0;
  while (src.length - from > CAPTION_MAX_CHARS) {
    const max = from + CAPTION_MAX_CHARS;
    const min = from + Math.max(CAPTION_MIN_CHARS, Math.round(CAPTION_MAX_CHARS * 0.5));
    let cut = max;
    let best = -1;
    for (let i = max; i >= min; i--) {
      const s = breakScore(src, i);
      // 同点なら後ろを採る(1枚に載る量を減らさない)
      if (s > best) {
        best = s;
        cut = i;
      }
      if (s >= 80) break; // 句読点が見つかればそれ以上は探さない
    }
    parts.push(src.slice(from, cut).trim());
    from = cut;
  }
  const tail = src.slice(from).trim();
  if (tail) {
    // 「です。」だけが1枚になると読む間もなく消える。前の行へ戻す
    if (tail.length < CAPTION_MIN_CHARS && parts.length > 0) {
      parts[parts.length - 1] += tail;
    } else {
      parts.push(tail);
    }
  }
  return parts.filter(Boolean);
}

/**
 * 声が出ている区間を音量から求める。
 *
 * 字幕の時刻は AI が耳で推定したもので、1秒前後ずれる。ずれた字幕は
 * 無いより気になるので、実際に声が始まった位置へ寄せる。
 * チャプターを沈黙の位置へ吸着させているのと同じ考え方。
 */
function speechFlags(levels: Float32Array): boolean[] {
  if (levels.length === 0) return [];
  const sorted = Float32Array.from(levels).sort();
  const floor = sorted[Math.floor(sorted.length * 0.2)];
  const peak = sorted[sorted.length - 1];
  const threshold = Math.max(floor * 3, peak * 0.06, 1e-4);
  return Array.from(levels, (v) => v > threshold);
}

/** ひと続きに声が出ている区間。 */
interface SpeechRun {
  start: number;
  end: number;
}

/**
 * 声が出ている区間をまとめる。
 * MIN_SILENCE_SEC より短い谷は区間の途中(促音・単語の切れ目)とみなす。
 */
export function speechRuns(levels: Float32Array, stepSec = 0.05): SpeechRun[] {
  const flags = speechFlags(levels);
  if (flags.length === 0) return [];
  const gap = Math.max(1, Math.round(MIN_SILENCE_SEC / stepSec));
  const runs: SpeechRun[] = [];
  let from = -1;
  let silent = 0;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i]) {
      if (from < 0) from = i;
      silent = 0;
    } else if (from >= 0) {
      silent++;
      if (silent >= gap) {
        runs.push({ start: from * stepSec, end: (i - silent + 1) * stepSec });
        from = -1;
        silent = 0;
      }
    }
  }
  if (from >= 0) runs.push({ start: from * stepSec, end: flags.length * stepSec });
  // ごく短い物音は発話とみなさない
  return runs.filter((r) => r.end - r.start >= 0.2);
}

/**
 * 「声が出ている時間だけを詰めた時計」と実時間の相互変換。
 *
 * 字幕がずれる一番の原因は、AI が耳で推定した時刻そのものにある。
 * 長い音声では推定誤差が数秒に達し、しかも後ろへ行くほど積み上がる。
 * そこで位置決めには AI の時刻を使わず、**実際に声が出ている区間**を
 * 物差しにして、文字数の比で割り当てる。こうすると誤差が溜まらない。
 */
function speechClock(runs: SpeechRun[]) {
  const prefix: number[] = [0];
  for (const r of runs) prefix.push(prefix[prefix.length - 1] + (r.end - r.start));
  const total = prefix[prefix.length - 1];

  /**
   * 詰めた時計 → 実時間。
   * 区間の継ぎ目ちょうどは「前の区間の終わり」ではなく「次の区間の頭」を返す。
   * 字幕の開始位置に使うので、無音の直前ではなく声の頭に置きたい。
   */
  const toReal = (s: number): number => {
    if (runs.length === 0) return s;
    const clamped = Math.max(0, Math.min(s, total));
    for (let i = 0; i < runs.length; i++) {
      if (clamped < prefix[i + 1] || i === runs.length - 1) {
        return runs[i].start + (clamped - prefix[i]);
      }
    }
    return runs[runs.length - 1].end;
  };

  /** 実時間 → 詰めた時計(無音の中なら次の声の頭) */
  const toSpeech = (t: number): number => {
    if (runs.length === 0) return t;
    for (let i = 0; i < runs.length; i++) {
      if (t < runs[i].start) return prefix[i];
      if (t <= runs[i].end) return prefix[i] + (t - runs[i].start);
    }
    return total;
  };

  return { total, toReal, toSpeech };
}

/**
 * at 以降で声が途切れる位置。字幕を消す時刻に使う。
 * 一瞬の谷では切らず、MIN_SILENCE_SEC 続けて無音になったところを終わりとする。
 */
function speechEndAfter(flags: boolean[], stepSec: number, at: number): number {
  const need = Math.max(1, Math.round(MIN_SILENCE_SEC / stepSec));
  let i = Math.max(0, Math.round(at / stepSec));
  // まだ声が始まっていなければ、まず始まるところまで進む
  while (i < flags.length && !flags[i]) i++;

  let silentFrom = -1;
  for (; i < flags.length; i++) {
    if (flags[i]) {
      silentFrom = -1;
      continue;
    }
    if (silentFrom < 0) silentFrom = i;
    if (i - silentFrom + 1 >= need) return silentFrom * stepSec;
  }
  return flags.length * stepSec;
}

/**
 * 区間に重なる字幕を、実際の発話に合わせて並べ直す。
 * levels は 50ms ごとの音量(波形の描画で作ったものを使い回す)。
 */
export function captionsForRange(
  transcript: TranscriptSegment[] | null | undefined,
  startSec: number,
  endSec: number,
  levels?: Float32Array,
  stepSec = 0.05,
): Caption[] {
  const all = toCaptions(transcript);

  // 1行ずつに割る。AI の時刻は「だいたいこの辺」の手がかりとしてだけ持つ
  const lines: { hint: number; text: string; speaker?: string; emphasis?: string[] }[] = [];
  for (let i = 0; i < all.length; i++) {
    const seg = all[i];
    const nextAt = all[i + 1]?.atSec ?? seg.atSec + 12;
    if (nextAt <= startSec || seg.atSec >= endSec) continue;
    const pieces = splitCaption(seg.text);
    const chars = pieces.reduce((n, p) => n + p.length, 0) || 1;
    const span = Math.max(0.8, Math.min(nextAt - seg.atSec, chars / SPEECH_CHARS_PER_SEC));
    let cursor = seg.atSec;
    for (const piece of pieces) {
      lines.push({ hint: cursor - startSec, text: piece, speaker: seg.speaker, emphasis: seg.emphasis?.filter(word => piece.includes(word)) });
      cursor += (span * piece.length) / chars;
    }
  }
  if (lines.length === 0) return [];

  const flags = levels ? speechFlags(levels) : [];
  const runs = levels ? speechRuns(levels, stepSec) : [];

  // 声の位置が取れないときだけ、AI の時刻をそのまま使う
  const starts =
    runs.length > 0
      ? placeOnSpeech(lines, runs)
      : lines.map((l) => Math.max(0, l.hint));

  const out: Caption[] = [];
  for (let i = 0; i < lines.length; i++) {
    let at = startSec + starts[i];
    if (out.length > 0 && at <= out[out.length - 1].atSec) {
      at = out[out.length - 1].atSec + 0.25;
    }
    const nextAt = i + 1 < starts.length ? startSec + starts[i + 1] : Infinity;
    // 声が途切れたら消す。次の字幕が来るまで出しっぱなしにしない
    const silence =
      flags.length > 0
        ? startSec + speechEndAfter(flags, stepSec, at - startSec) + CAPTION_TAIL_SEC
        : Infinity;
    const end = Math.min(nextAt - 0.05, silence, at + CAPTION_MAX_SEC);
    const boundedEnd = Math.min(endSec, nextAt, Math.max(at + 0.4, end));
    if (boundedEnd > at) out.push({ atSec: at, endSec: boundedEnd, text: lines[i].text, speaker: lines[i].speaker, emphasis: lines[i].emphasis });
  }
  return out;
}

/**
 * 各行の開始位置を、実際に声が出ている区間の上に置き直す(区間の先頭からの秒)。
 *
 * やり方は2段構え。
 *
 * 1. **錨(いかり)を打つ**: AI の時刻が声の始まりの近くを指している行は、
 *    そこを信じて固定する。話者交代のような大きな切れ目を拾える。
 * 2. **錨と錨の間を文字数で割る**: 日本語は1秒あたりの文字数がおおむね
 *    一定なので、「声が出ている時間」を文字数の比で分ければ実際の発話に近づく。
 *
 * 錨が1つも無くても、先頭と末尾を錨とみなすので必ず区間全体に収まる。
 * 時刻を積み上げていく方式と違い、誤差がうしろに溜まらない。
 */
function placeOnSpeech(lines: { hint: number; text: string }[], runs: SpeechRun[]): number[] {
  const clock = speechClock(runs);

  // 1. まず錨なしで置く。これが「誤差の溜まらない基準線」になる
  const baseline = distributeByChars(lines, new Map(), clock);

  // 2. 基準線と食い違わない錨だけを採る。
  //    近くの声の頭に吸着させるだけだと、AI の時刻が1つ隣の発話に
  //    寄ってしまうことがある(実際にこれで全体が1秒ずれていた)。
  //    基準線から離れた吸着先は「隣に飛んだ」とみなして捨てる。
  const anchors = new Map<number, number>();
  let prev = -1;
  for (let i = 0; i < lines.length; i++) {
    const hint = lines[i].hint;
    if (!Number.isFinite(hint)) continue;
    let best = -1;
    let bestDiff = SNAP_TOLERANCE_SEC;
    for (const r of runs) {
      const diff = Math.abs(r.start - hint);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = r.start;
      }
    }
    if (best < 0) continue;
    if (Math.abs(best - baseline[i]) > ANCHOR_AGREE_SEC) continue;
    const s = clock.toSpeech(best);
    if (s <= prev) continue;
    anchors.set(i, s);
    prev = s;
  }

  // 3. 採用した錨で置き直す
  return distributeByChars(lines, anchors, clock);
}

/** 錨と錨の間を、文字数の比で「詰めた時計」の上に配る。 */
function distributeByChars(
  lines: { hint: number; text: string }[],
  anchors: Map<number, number>,
  clock: ReturnType<typeof speechClock>,
): number[] {
  const { total, toReal } = clock;
  const starts = new Array<number>(lines.length).fill(0);
  const points = [...anchors.keys()].sort((a, b) => a - b);
  const bounds = [-1, ...points, lines.length];
  for (let b = 0; b < bounds.length - 1; b++) {
    const from = bounds[b];
    const to = bounds[b + 1];
    const fromSpeech = from < 0 ? 0 : anchors.get(from)!;
    const toSpeechAt = to >= lines.length ? total : anchors.get(to)!;
    if (from >= 0) starts[from] = toReal(fromSpeech);

    const between: number[] = [];
    for (let i = from + 1; i < to; i++) between.push(i);
    if (between.length === 0) continue;
    // 先頭に錨が無い区間は、その錨自身のぶんを含めない
    const chars = between.reduce((n, i) => n + Math.max(1, lines[i].text.length), 0);
    const head = from < 0 ? 0 : Math.max(1, lines[from].text.length);
    const width = Math.max(0, toSpeechAt - fromSpeech);
    let cursor = fromSpeech + (width * head) / (chars + head);
    for (const i of between) {
      starts[i] = toReal(cursor);
      cursor += (width * Math.max(1, lines[i].text.length)) / (chars + head);
    }
  }
  return starts;
}

/** 波形の帯。音が鳴っていることを目で分からせる(無音再生への対策)。 */
function drawBars(
  ctx: CanvasRenderingContext2D,
  levels: Float32Array,
  at: number,
  accent: string,
): void {
  const bars = 48;
  const width = CLIP_WIDTH * 0.72;
  const x0 = (CLIP_WIDTH - width) / 2;
  const y = CLIP_HEIGHT * 0.845;
  const gap = width / bars;
  const barWidth = gap * 0.5;
  const maxHeight = CLIP_HEIGHT * 0.05;
  ctx.fillStyle = accent;
  for (let i = 0; i < bars; i++) {
    // 現在位置を中心に前後の音量を並べ、流れているように見せる
    const idx = Math.round((at - (bars / 2 - i) * 0.05) / 0.05);
    const v = levels[Math.max(0, Math.min(levels.length - 1, idx))] ?? 0;
    const h = Math.max(6, maxHeight * Math.min(1, v * 3.2));
    ctx.globalAlpha = 0.35 + Math.min(0.65, v * 2.2);
    ctx.beginPath();
    ctx.roundRect(x0 + i * gap, y - h / 2, barWidth, h, barWidth / 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/**
 * 区間の音声だけをデコードする。
 * 60分ぶんを丸ごと展開するとスマホでは落ちるため、必要な秒数だけ取り出す。
 */
async function decodeRecordingRange(
  input: Input,
  startSec: number,
  endSec: number,
  signal?: AbortSignal,
): Promise<{ buffer: AudioBuffer; levels: Float32Array }> {
  signal?.throwIfAborted();
  const track = await input.getPrimaryAudioTrack();
  if (!track) throw new Error("音声を読み取れませんでした");

  const sampleRate = track.sampleRate;
  const channels = Math.min(2, track.numberOfChannels);
  const originFrame = Math.round(startSec * sampleRate);
  const frames = Math.max(1, Math.round(endSec * sampleRate) - originFrame);
  const buffer = new AudioBuffer({ numberOfChannels: channels, length: frames, sampleRate });
  const planes = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c));

  for await (const sample of samplesOnSourceClock(track, startSec, endSec, signal)) {
    if (signal?.aborted) {
      sample.close();
      signal.throwIfAborted();
    }
    const offset = Math.round(sample.timestamp * sampleRate) - originFrame;
    const count = Math.min(sample.numberOfFrames, frames - offset);
    if (count <= 0) {
      sample.close();
      continue;
    }
    const tmp = new Float32Array(sample.numberOfFrames);
    for (let c = 0; c < channels; c++) {
      sample.copyTo(tmp, {
        planeIndex: Math.min(c, sample.numberOfChannels - 1),
        format: "f32-planar",
      });
      const dest = planes[c];
      for (let i = 0; i < count; i++) {
        const at = offset + i;
        if (at >= 0 && at < frames) dest[at] = tmp[i];
      }
    }
    sample.close();
  }

  // 50ms ごとの音量。波形の描画に使う
  const step = Math.round(sampleRate * 0.05);
  const levels = new Float32Array(Math.ceil(frames / step));
  for (let i = 0; i < levels.length; i++) {
    let sum = 0;
    const from = i * step;
    const to = Math.min(frames, from + step);
    for (let j = from; j < to; j++) sum += planes[0][j] * planes[0][j];
    levels[i] = Math.sqrt(sum / Math.max(1, to - from));
  }

  return { buffer, levels };
}

function pcmWav(buffer: AudioBuffer): ArrayBuffer {
  const { numberOfChannels: channels, length, sampleRate } = buffer;
  const bytes = new ArrayBuffer(44 + length * channels * 2);
  const view = new DataView(bytes);
  const ascii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  ascii(0, "RIFF"); ascii(8, "WAVE"); ascii(12, "fmt "); ascii(36, "data");
  view.setUint32(4, bytes.byteLength - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, bytes.byteLength - 44, true);
  for (let c = 0; c < channels; c++) {
    const plane = buffer.getChannelData(c);
    for (let i = 0; i < length; i++) {
      view.setInt16(44 + (i * channels + c) * 2, Math.round(Math.max(-1, Math.min(1, plane[i])) * 32767), true);
    }
  }
  return bytes;
}

/** Use PCM for the short transcription excerpt so MP3 priming does not shift its clock. */
export async function prepareCaptionAudio(file: Blob, startSec: number, endSec: number, signal?: AbortSignal) {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const { buffer } = await measureStage("caption-audio-decode", () => decodeRecordingRange(input, startSec, endSec, signal));
    const planes = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    const activity = detectActivity(planes, buffer.sampleRate);
    const mono = new AudioBuffer({ length: buffer.length, sampleRate: buffer.sampleRate, numberOfChannels: 1 });
    const monoSamples = mono.getChannelData(0);
    const [left, right] = planes;
    for (let i = 0; i < monoSamples.length; i++) {
      const l = left[i];
      const r = right?.[i] ?? l;
      const mixed = (l + r) / 2;
      // Opposite-polarity microphones can cancel in a simple stereo average.
      monoSamples[i] = right && l * r < 0 && Math.abs(mixed) < Math.max(Math.abs(l), Math.abs(r)) * 0.2
        ? (Math.abs(l) >= Math.abs(r) ? l : r)
        : mixed;
    }
    if (mono.sampleRate === 16000) return { wav: pcmWav(mono), activity };
    const context = new OfflineAudioContext(1, Math.ceil(mono.duration * 16000), 16000);
    const source = context.createBufferSource();
    source.buffer = mono;
    source.connect(context.destination);
    source.start();
    const rendered = await context.startRendering();
    signal?.throwIfAborted();
    return { wav: pcmWav(rendered), activity };
  } finally {
    input.dispose();
  }
}

/** The preview plays the same sample range as export without MP3 delay. */
export async function createCaptionPreview(file: Blob, startSec: number, endSec: number): Promise<Blob> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const { buffer } = await decodeRecordingRange(input, startSec, endSec);
    return new Blob([pcmWav(buffer)], { type: "audio/wav" });
  } finally {
    input.dispose();
  }
}

/**
 * その動画の映像を、この端末で使えるか。
 *
 * 形として読めることと、復号できることは別。ブラウザの録画機能で作った
 * MP4 の中身が VP9 だと、読めはするが再生できない、ということが起きる。
 * 書き出しの瞬間に分かるのでは遅いので、選んだ直後に確かめられるようにする。
 */
export async function inspectVideo(file: Blob): Promise<{ hasVideo: boolean; decodable: boolean }> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const track = await input.getPrimaryVideoTrack();
    return { hasVideo: !!track, decodable: track ? await track.canDecode().catch(() => false) : false };
  } finally {
    input.dispose();
  }
}

/** Read container metadata without decoding or sending the stored episode. */
export async function inspectClipSource(file: Blob): Promise<{ durationSec: number; hasVideo: boolean }> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !(await track.canDecode())) throw new Error("音声を読み取れませんでした");
    const durationSec = await track.computeDuration();
    if (!(durationSec > 0) || !Number.isFinite(durationSec)) throw new Error("音声の長さを読み取れませんでした");
    const video = await input.getPrimaryVideoTrack();
    return { durationSec, hasVideo: !!video && await video.canDecode().catch(() => false) };
  } finally {
    input.dispose();
  }
}

export async function captionActivityForRange(file: Blob, startSec: number, endSec: number, signal?: AbortSignal) {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const { buffer } = await decodeRecordingRange(input, startSec, endSec, signal);
    return detectActivity(Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch)), buffer.sampleRate);
  } finally {
    input.dispose();
  }
}

/** 表紙(カバー画像)の候補。選ぶための小さな絵と、その時刻。 */
export interface CoverCandidate {
  atSec: number;
  /** 選択用の縮小画像(data URL)。 */
  thumb: string;
}

/**
 * 区間の中から表紙の候補になるコマを何枚か取り出す。
 *
 * フィードで最初に目に入るのは表紙の1枚で、そこで見られるかどうかが決まる。
 * 先頭のコマがたまたま目を閉じていたり被写体が見切れていたりすることは多いので、
 * 選べるようにする。
 */
export async function sampleCoverFrames(
  file: Blob,
  startSec: number,
  endSec: number,
  count = 6,
  thumbHeight = 240,
): Promise<CoverCandidate[]> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  const track = await input.getPrimaryVideoTrack();
  // 復号できない映像から表紙は作れない。ここで空を返し、呼び出し側に伝える
  if (!track || !(await track.canDecode())) return [];
  const sink = new VideoSampleSink(track);
  // 両端は切り替わりの途中に当たりやすいので、内側に寄せて等間隔に取る
  const span = Math.max(0, endSec - startSec);
  const stamps = Array.from(
    { length: count },
    (_, i) => startSec + (span * (i + 0.5)) / count,
  );

  const out: CoverCandidate[] = [];
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  let i = 0;
  for await (const sample of sink.samplesAtTimestamps(stamps)) {
    const atSec = stamps[i++];
    if (!sample) continue;
    const w = sample.displayWidth;
    const h = sample.displayHeight;
    canvas.height = thumbHeight;
    canvas.width = Math.max(1, Math.round((w / h) * thumbHeight));
    ctx.drawImage(sample.toCanvasImageSource(), 0, 0, canvas.width, canvas.height);
    sample.close();
    out.push({ atSec, thumb: canvas.toDataURL("image/jpeg", 0.7) });
  }
  return out;
}

/**
 * 表紙を1枚の画像として書き出す。
 *
 * 動画そのものは触らない。映像に静止画を挟むと音とのずれが出るし、
 * Instagram も YouTube も「表紙だけ別の画像を上げる」ができるため、
 * 別ファイルにするほうが安全で使い勝手もよい。
 * 見た目は動画の1コマと同じ作りにして、番組としての印象を揃える。
 */
export async function renderCover(opts: {
  videoFile: Blob;
  atSec: number;
  hook: string;
  showName: string;
  accent: string;
  signal?: AbortSignal;
}): Promise<Blob> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(opts.videoFile) });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error("動画の映像を読み取れませんでした");
  const sink = new VideoSampleSink(track);

  // 描き終わるまで sample を閉じられない(toCanvasImageSource が中身を指すため)。
  // 閉じ忘れると WebCodecs のバッファが GC 任せになり警告が出るので、
  // 描画まで済ませてから確実に閉じる。
  const canvas = document.createElement("canvas");
  canvas.width = CLIP_WIDTH;
  canvas.height = CLIP_HEIGHT;
  const ctx = canvas.getContext("2d")!;
  let drawn = false;

  for await (const sample of sink.samplesAtTimestamps([opts.atSec])) {
    if (!sample) break;
    try {
      // 表紙に字幕と波形は要らない。見出しだけを大きく見せる
      drawFrame(
        ctx,
        {
          hook: opts.hook,
          showName: opts.showName,
          accent: opts.accent,
        },
        [],
        new Float32Array(0),
        0,
        1,
        {
          width: sample.displayWidth,
          height: sample.displayHeight,
          image: sample.toCanvasImageSource(),
        },
        { bars: false, timeBar: false },
      );
      drawn = true;
    } finally {
      sample.close();
    }
    break;
  }
  if (!drawn) throw new Error("その位置のコマを取り出せませんでした");

  return await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("表紙を書き出せませんでした"))),
      "image/jpeg",
      0.92,
    ),
  );
}

/** 元動画のコマ。VideoSample は width/height を持たないので別扱いにする。 */
interface Frame {
  width: number;
  height: number;
  image: CanvasImageSource;
}

/** 1フレーム描く。区間内の経過秒 t を受け取る。 */
type TextLayout = { size: number; font: string; lines: string[] };

function fittedText(
  ctx: CanvasRenderingContext2D, text: string, width: number, maxLines: number,
  initialSize: number, cache?: Map<string, TextLayout>,
): TextLayout {
  const key = cache ? `${maxLines}:${text}` : "";
  const cached = cache?.get(key);
  if (cached) {
    ctx.font = cached.font;
    return cached;
  }
  let size = initialSize;
  let lines: string[] = [];
  let font = ctx.font;
  for (let i = 0; i < 20; i++) {
    font = `bold ${size}px ${FONT_STACK}`;
    ctx.font = font;
    lines = wrapJapanese(ctx, text, width);
    if (lines.length <= maxLines) break;
    size = Math.round(size * 0.92);
  }
  const layout = { size, font, lines };
  cache?.set(key, layout);
  return layout;
}

function drawFrame(
  ctx: CanvasRenderingContext2D,
  opts: Pick<ClipOptions, "accent" | "background" | "logo" | "showName" | "episodeNumber" | "hook">,
  captions: Caption[],
  levels: Float32Array,
  t: number,
  duration: number,
  frame?: Frame | null,
  /** 表紙として1枚だけ描くときは、波形と残り時間のバーを省く。 */
  parts: { bars?: boolean; timeBar?: boolean; textLayouts?: Map<string, TextLayout> } = {},
): void {
  const W = CLIP_WIDTH;
  const H = CLIP_HEIGHT;
  const pad = W * 0.075;
  const accent = opts.accent;

  ctx.fillStyle = "#0a0a0a";
  ctx.fillRect(0, 0, W, H);

  // 元動画のコマがあればそれを、無ければ静止画を敷く。
  // どちらも短辺に合わせて中央で切り出す(横長の動画は左右が切れる)
  const bg = frame ?? opts.background;
  if (bg) {
    const image = "image" in bg ? bg.image : bg;
    const scale = Math.max(W / bg.width, H / bg.height);
    ctx.drawImage(
      image,
      (W - bg.width * scale) / 2,
      (H - bg.height * scale) / 2,
      bg.width * scale,
      bg.height * scale,
    );
  }

  // 文字を読ませるための暗幕は、上下の帯だけに掛ける。
  // 全面に掛けると元の映像が潰れる。動画から作る場合はそれが主役なので、
  // 中央は触らない(字幕は縁取りで読ませる)。
  const top = ctx.createLinearGradient(0, 0, 0, H * 0.26);
  top.addColorStop(0, "rgba(8, 8, 8, 0.7)");
  top.addColorStop(1, "rgba(8, 8, 8, 0)");
  ctx.fillStyle = top;
  ctx.fillRect(0, 0, W, H * 0.26);

  const bottom = ctx.createLinearGradient(0, H * 0.74, 0, H);
  bottom.addColorStop(0, "rgba(8, 8, 8, 0)");
  bottom.addColorStop(1, "rgba(8, 8, 8, 0.8)");
  ctx.fillStyle = bottom;
  ctx.fillRect(0, H * 0.74, W, H * 0.26);

  ctx.textBaseline = "top";

  // 番組名(小さく・字間を開けて)
  let y = H * 0.085;
  if (opts.logo) {
    const size = W * 0.075;
    ctx.drawImage(opts.logo, pad, y, size, size);
    y += size + W * 0.026;
  }
  if (opts.showName) {
    const size = W * 0.03;
    ctx.font = `700 ${size}px ${FONT_STACK}`;
    ctx.fillStyle = accent;
    ctx.fillText(opts.episodeNumber ? `${opts.showName}  ·  #${opts.episodeNumber}` : opts.showName, pad, y);
    y += size * 1.9;
  }

  // 見出し。最初の2秒で読ませたいので画面上部に置く
  if (opts.hook) {
    const { size, lines } = fittedText(ctx, opts.hook, W - pad * 2, 3, W * 0.082, parts.textLayouts);
    // 明るい映像の上でも読めるよう、見出しにも縁取りを入れる
    ctx.lineWidth = size * 0.16;
    ctx.strokeStyle = "rgba(8, 8, 8, 0.8)";
    ctx.lineJoin = "round";
    for (const line of lines) {
      ctx.strokeText(line, pad, y);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(line, pad, y);
      y += size * 1.28;
    }
  }

  // 字幕。いま話している行だけを出す(声が止まったら消える)
  const current = displayCueAt(captions, t);
  if (current) {
    const { size, lines } = fittedText(ctx, current.text, W - pad * 2, 4, W * 0.068, parts.textLayouts);
    const lineHeight = size * 1.36;
    const blockTop = H * 0.63 - (lines.length * lineHeight) / 2;
    ctx.textAlign = "center";
    if (current.speaker) {
      ctx.font = `bold ${W * 0.035}px ${FONT_STACK}`;
      ctx.fillStyle = current.speakerColor ?? accent;
      ctx.strokeStyle = "rgba(8, 8, 8, 0.95)";
      ctx.lineWidth = 5;
      ctx.strokeText(current.speaker.slice(0, 24), W / 2, blockTop - lineHeight * 0.65);
      ctx.fillText(current.speaker.slice(0, 24), W / 2, blockTop - lineHeight * 0.65);
      ctx.font = `bold ${size}px ${FONT_STACK}`;
    }
    for (let i = 0; i < lines.length; i++) {
      const ly = blockTop + i * lineHeight;
      // 背景がどんな写真でも読めるよう、縁取りしてから塗る
      ctx.lineWidth = size * 0.2;
      ctx.strokeStyle = "rgba(8, 8, 8, 0.85)";
      ctx.lineJoin = "round";
      ctx.strokeText(lines[i], W / 2, ly);
      ctx.fillStyle = current.emphasis?.some(word => lines[i].includes(word)) ? "#ffe680" : (current.speakerColor ?? "#ffffff");
      ctx.fillText(lines[i], W / 2, ly);
    }
    ctx.textAlign = "left";
  }

  if (parts.bars !== false) drawBars(ctx, levels, t, accent);

  // 残り時間のバー。最後まで見てもらうため
  if (parts.timeBar !== false) {
    const barY = H - H * 0.045;
    ctx.fillStyle = "rgba(255, 255, 255, 0.22)";
    ctx.fillRect(pad, barY, W - pad * 2, 8);
    ctx.fillStyle = accent;
    ctx.fillRect(pad, barY, (W - pad * 2) * Math.min(1, t / duration), 8);
  }
}

/**
 * 縦型動画を H.264/AAC の MP4、または対応端末で WebM に書き出す。
 */
export async function renderClip(opts: ClipOptions): Promise<Blob> {
  const { startSec, endSec, onProgress, signal } = opts;


  onProgress?.(0.02);
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(opts.recording) });
  let output: Output | undefined;
  let canvas: HTMLCanvasElement | undefined;
  let reducedCanvas: HTMLCanvasElement | undefined;
  let drawingMs = 0;
  let encodingMs = 0;
  let completed = false;
  try {
    const { buffer, levels } = await measureStage("video-audio-decode", () => decodeRecordingRange(input, startSec, endSec, signal));
    const duration = buffer.duration;
    // 動画から作る場合は、その映像を背景として使う。
    // ただし端末が復号できない形式のことがある(ブラウザの録画で作った
    // MP4 の中身が VP9、など)。そこで丸ごと失敗させると、音声も字幕も
    // 揃っているのに何も作れない。**映像だけ諦めて**単色の背景で作る。
    const videoTrack = opts.useVideo ? await input.getPrimaryVideoTrack() : null;
    const usableVideo = videoTrack ? await videoTrack.canDecode() : false;
    if (videoTrack && !usableVideo) opts.onVideoUnusable?.();
    const frameSink = usableVideo && videoTrack ? new VideoSampleSink(videoTrack) : null;
    if (signal?.aborted) throw new DOMException("中止しました", "AbortError");
    onProgress?.(0.25);

    const captions = opts.captionCues ?? [];
    const drawing = { textLayouts: new Map<string, TextLayout>() };

    canvas = document.createElement("canvas");
    const resolution = opts.resolution ?? "sns";
    const { width, height, fps, bitrate } = clipProfile(resolution);
    const reduced = resolution === "sns";
    const drawFps = reduced ? retroVideo.short.fps : fps;
    canvas.width = width;
    canvas.height = height;
    const outputCtx = canvas.getContext("2d", { alpha: false });
    if (!outputCtx) throw new Error("描画できませんでした");
    if (reduced) {
      reducedCanvas = document.createElement("canvas");
      reducedCanvas.width = retroVideo.short.width;
      reducedCanvas.height = retroVideo.short.height;
      outputCtx.imageSmoothingQuality = "low";
    }
    const ctx = reducedCanvas ? reducedCanvas.getContext("2d", { alpha: false }) : outputCtx;
    if (!ctx) throw new Error("描画できませんでした");
    const scale = (reducedCanvas?.width ?? width) / CLIP_WIDTH;
    ctx.scale(scale, scale);

    const cap = opts.capability ?? (await detectCapability(resolution));
    if (!cap) throw new Error("この端末では動画を書き出せません");
    output = new Output({
      format: cap.mp4 ? new Mp4OutputFormat({ fastStart: "in-memory" }) : new WebMOutputFormat(),
      target: new BufferTarget(),
    });
    const videoSource = new CanvasSource(canvas, { codec: cap.videoCodec, bitrate });
    const audioSource = new AudioBufferSource({
      codec: cap.audioCodec,
      bitrate: CLIP_AUDIO_BITRATE,
      transform: buffer.sampleRate === CLIP_AUDIO_RATE ? undefined : { sampleRate: CLIP_AUDIO_RATE },
    });
    output.addVideoTrack(videoSource, { frameRate: fps });
    output.addAudioTrack(audioSource);
    await output.start();

    signal?.throwIfAborted();
    await measureStage("video-audio-encode", () => audioSource.add(buffer));
    signal?.throwIfAborted();
    audioSource.close();

    const totalFrames = Math.ceil(duration * fps - 1e-7);
    const framesPerDraw = fps / drawFps;
    const draws = Math.ceil(totalFrames / framesPerDraw);
    const drawAndEncode = async (index: number, frame?: Frame | null) => {
      signal?.throwIfAborted();
      const first = index * framesPerDraw;
      const drawStarted = performance.now();
      drawFrame(ctx, opts, captions, levels, first / fps, duration, frame, drawing);
      if (reducedCanvas) outputCtx.drawImage(reducedCanvas, 0, 0, width, height);
      drawingMs += performance.now() - drawStarted;
      const encodeStarted = performance.now();
      try {
        for (let i = first; i < Math.min(first + framesPerDraw, totalFrames); i++) {
          signal?.throwIfAborted();
          const t = i / fps;
          await videoSource.add(t, Math.min(1 / fps, duration - t));
        }
      } finally {
        encodingMs += performance.now() - encodeStarted;
      }
      if (index % 15 === 0) onProgress?.(0.25 + 0.7 * (index / draws));
    };

    if (frameSink) {
      // Sample and draw only the frames the profile actually uses.
      const firstVideoTime = await videoTrack!.getFirstTimestamp();
      const stamps = Array.from({ length: draws }, (_, i) => Math.max(firstVideoTime, startSec + i / drawFps));
      let i = 0;
      let previous: VideoSample | null = null;
      try {
        for await (const sample of frameSink.samplesAtTimestamps(stamps)) {
          if (sample && sample !== previous) {
            previous?.close();
            previous = sample;
          }
          const frame = previous ? {
            width: previous.displayWidth,
            height: previous.displayHeight,
            image: previous.toCanvasImageSource(),
          } : null;
          await drawAndEncode(i++, frame);
        }
      } finally {
        previous?.close();
      }
    } else {
      for (let i = 0; i < draws; i++) await drawAndEncode(i);
    }
    await measureStage("video-finalize", async () => {
      videoSource.close();
      await output!.finalize();
    });
    onProgress?.(1);

    const bytes = (output.target as BufferTarget).buffer;
    if (!bytes) throw new Error("動画を書き出せませんでした");
    return await measureStage("video-blob", async () => {
      const blob = new Blob([bytes], { type: cap.mp4 ? "video/mp4" : "video/webm" });
      completed = true;
      return blob;
    });
  } finally {
    recordTiming("video-draw", drawingMs, completed);
    recordTiming("video-encode", encodingMs, completed);
    input.dispose();
    if (output?.state === "started") await output.cancel().catch(() => {});
    if (canvas) canvas.width = canvas.height = 1;
    if (reducedCanvas) reducedCanvas.width = reducedCanvas.height = 1;
  }
}
