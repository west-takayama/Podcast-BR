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
import { wrapJapanese, wrapPhrases } from "./wrap";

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
 * 開いた録音は、その録音を使っている間だけ取っておく。
 *
 * MP3 には目次が無いので、55分の場所を読むには頭から数え直すしかない。
 * 試聴・字幕・書き出しのたびに開き直すと、長い回ほど毎回待たせる。
 */
const openRecordings = new WeakMap<Blob, Input>();

async function withRecording<T>(file: Blob, use: (input: Input) => Promise<T>): Promise<T> {
  let input = openRecordings.get(file);
  if (!input) {
    input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
    openRecordings.set(file, input);
  }
  try {
    return await use(input);
  } catch (error) {
    // 読めなくなった状態を持ち越さない。次は開き直す
    if (openRecordings.get(file) === input) openRecordings.delete(file);
    throw error;
  }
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
  return withRecording(file, async input => {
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
  });
}

/** The preview plays the same sample range as export without MP3 delay. */
export async function createCaptionPreview(file: Blob, startSec: number, endSec: number): Promise<Blob> {
  return withRecording(file, async input => {
    const { buffer } = await decodeRecordingRange(input, startSec, endSec);
    return new Blob([pcmWav(buffer)], { type: "audio/wav" });
  });
}

/**
 * その動画の映像を、この端末で使えるか。
 *
 * 形として読めることと、復号できることは別。ブラウザの録画機能で作った
 * MP4 の中身が VP9 だと、読めはするが再生できない、ということが起きる。
 * 書き出しの瞬間に分かるのでは遅いので、選んだ直後に確かめられるようにする。
 */
export async function inspectVideo(file: Blob): Promise<{ hasVideo: boolean; decodable: boolean }> {
  return withRecording(file, async input => {
    const track = await input.getPrimaryVideoTrack();
    return { hasVideo: !!track, decodable: track ? await track.canDecode().catch(() => false) : false };
  });
}

/** Read container metadata without decoding or sending the stored episode. */
export async function inspectClipSource(file: Blob): Promise<{ durationSec: number; hasVideo: boolean }> {
  return withRecording(file, async input => {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !(await track.canDecode())) throw new Error("音声を読み取れませんでした");
    const durationSec = await track.computeDuration();
    if (!(durationSec > 0) || !Number.isFinite(durationSec)) throw new Error("音声の長さを読み取れませんでした");
    const video = await input.getPrimaryVideoTrack();
    return { durationSec, hasVideo: !!video && await video.canDecode().catch(() => false) };
  });
}

export async function captionActivityForRange(file: Blob, startSec: number, endSec: number, signal?: AbortSignal) {
  return withRecording(file, async input => {
    const { buffer } = await decodeRecordingRange(input, startSec, endSec, signal);
    return detectActivity(Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch)), buffer.sampleRate);
  });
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
  return withRecording(file, async input => {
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
  });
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
  return withRecording(opts.videoFile, async input => {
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
  });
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
    lines = wrapPhrases(ctx, text, width);
    if (lines.length > maxLines) lines = wrapJapanese(ctx, text, width); // 縮めるよりは、語の途中で折る
    if (lines.length <= maxLines) break;
    size = Math.round(size * 0.92);
  }
  const layout = { size, font, lines };
  cache?.set(key, layout);
  return layout;
}

interface Caption {
  atSec: number;
  endSec: number;
  text: string;
  speaker?: string;
  speakerColor?: string;
  emphasis?: string[];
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
  return withRecording(opts.recording, input => renderFrom(input, opts));
}

async function renderFrom(input: Input, opts: ClipOptions): Promise<Blob> {
  const { startSec, endSec, onProgress, signal } = opts;

  onProgress?.(0.02);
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
    if (output?.state === "started") await output.cancel().catch(() => {});
    if (canvas) canvas.width = canvas.height = 1;
    if (reducedCanvas) reducedCanvas.width = reducedCanvas.height = 1;
  }
}
