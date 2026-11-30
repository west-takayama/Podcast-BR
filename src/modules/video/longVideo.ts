import { ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, BlobSource, EncodedPacket, EncodedVideoPacketSource,
  Input, Mp4OutputFormat, Output, StreamTarget, canEncodeAudio } from "mediabunny";

import { createQuietBgm } from "../../lib/audio/quietBgm";
import { measureStage } from "../../lib/timing";
import { retroVideo, snsVideo } from "../../lib/video/profiles";

export type VideoResolution = 360 | 480 | 720;
const widths: Record<VideoResolution, number> = { 360: 640, 480: 854, 720: 1280 };
const videoBitrates: Record<VideoResolution, number> = { 360: 350_000, 480: 500_000, 720: 750_000 };

function fittedText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, width: number) {
  const lines: string[] = [""];
  for (const char of text) {
    const last = lines.length - 1;
    if (ctx.measureText(lines[last] + char).width > width) {
      if (lines.length === 4) { lines[last] = lines[last].slice(0, -1) + "…"; break; }
      lines.push(char);
    } else lines[last] += char;
  }
  lines.forEach((line, index) => ctx.fillText(line, x, y + 62 * index, width));
}

async function coverFrame(title: string, number: string, height: VideoResolution, cover?: Blob) {
  const canvas = document.createElement("canvas");
  canvas.width = widths[height];
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  ctx.scale(canvas.width / 1920, canvas.height / 1080);
  ctx.fillStyle = "#121212";
  ctx.fillRect(0, 0, 1920, 1080);
  ctx.fillStyle = "#ffd400";
  ctx.fillRect(96, 704, 142, 8);
  ctx.font = "bold 50px sans-serif";
  ctx.fillText("BRIDGE RADIO", 190, 256);
  ctx.font = "bold 34px sans-serif";
  ctx.fillText("EPISODE  " + number, 96, 373);
  const logo = await fetch(new URL("icon-192.png", document.baseURI)).then(r => r.ok ? r.blob().then(blob => createImageBitmap(blob)) : undefined).catch(() => undefined);
  try { if (logo) ctx.drawImage(logo, 96, 192, 74, 74); } finally { logo?.close(); }
  const bitmap = cover ? await createImageBitmap(cover) : undefined;
  try {
    if (bitmap) {
      const factor = 640 / Math.max(bitmap.width, bitmap.height);
      ctx.drawImage(bitmap, 1438 - bitmap.width * factor / 2, 540 - bitmap.height * factor / 2, bitmap.width * factor, bitmap.height * factor);
    }
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 60px sans-serif";
    fittedText(ctx, title, 96, 464, bitmap ? 940 : 1600);
  } finally { bitmap?.close(); }
  return canvas;
}

const frameTimestamp = (index: number, fps: number) => Math.round(index * 1_000_000 / fps);
// The muxer uses the selected output frame grid. Allow encoder timestamp quantization
// well below one frame interval, while rejecting dropped or reordered frames.
const timestampToleranceUs = 1_000;

async function encodeStillGop(canvas: HTMLCanvasElement, config: VideoEncoderConfig, signal: AbortSignal) {
  if (!(await VideoEncoder.isConfigSupported(config)).supported) {
    throw new DOMException("この端末では選択した画質のH.264を書き出せません。", "NotSupportedError");
  }
  signal.throwIfAborted();
  const fps = config.framerate!;
  const gopSize = fps * 2;
  const gop: EncodedPacket[] = [];
  let metadata: EncodedVideoChunkMetadata | undefined;
  let issue: DOMException | undefined;
  const encoder = new VideoEncoder({ error: error => { issue = error; }, output: (chunk, meta) => {
    gop.push(EncodedPacket.fromEncodedChunk(chunk));
    if (!metadata && meta?.decoderConfig) metadata = meta;
  } });
  try {
    encoder.configure(config);
    for (let index = 0; index < gopSize; index++) {
      signal.throwIfAborted();
      const timestamp = frameTimestamp(index, fps);
      const frame = new VideoFrame(canvas, { timestamp, duration: frameTimestamp(index + 1, fps) - timestamp });
      try { encoder.encode(frame, { keyFrame: index === 0 }); } finally { frame.close(); }
    }
    await encoder.flush().catch(error => { throw issue ?? error; });
    signal.throwIfAborted();
    if (issue) throw issue;
    if (gop.length !== gopSize || gop[0].type !== "key" || !metadata?.decoderConfig ||
      gop.some((packet, index) => Math.abs(packet.microsecondTimestamp - frameTimestamp(index, fps)) > timestampToleranceUs)) {
      throw new DOMException("H.264の書き出しに失敗しました。映像フレームの数、順序、または設定を確認できませんでした。", "NotSupportedError");
    }
    return { gop, metadata };
  } finally { if (encoder.state !== "closed") encoder.close(); }
}

async function encodeStill(canvas: HTMLCanvasElement, height: VideoResolution, fps: number, bitrate: number, signal: AbortSignal) {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") {
    throw new DOMException("この端末では選択した画質のH.264を書き出せません。", "NotSupportedError");
  }
  const config: VideoEncoderConfig = { codec: "avc1.420028", width: canvas.width, height,
    bitrate, framerate: fps, avc: { format: "avc" } };
  try {
    return await encodeStillGop(canvas, { ...config, latencyMode: "realtime" }, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof DOMException) || !["NotSupportedError", "EncodingError"].includes(error.name)) throw error;
    // Realtime encoders may drop frames under load. Retry the two-second GOP once
    // with frame completeness preferred over low latency.
    return encodeStillGop(canvas, { ...config, latencyMode: "quality" }, signal);
  }
}

export async function generateLongVideo(args: {
  file: File; title: string; number: string; cover?: Blob; height: VideoResolution; retro?: boolean; snsRetro?: boolean; bgm?: boolean;
  signal: AbortSignal; onProgress: (progress: number) => void;
}) {
  const { file, title, number, cover, signal, onProgress } = args;
  const profile = args.snsRetro ? snsVideo.feature : args.retro ? retroVideo.feature : undefined;
  const height = profile?.height ?? args.height;
  const fps = profile?.fps ?? 24;
  const videoBitrate = profile?.bitrate ?? videoBitrates[height];
  const gopSize = fps * 2;
  signal.throwIfAborted();
  const storageUnsupported = () => new DOMException("このブラウザーは動画の保存領域に対応していません。編集済み音源は保存されています。", "NotSupportedError");
  if (typeof navigator.storage?.getDirectory !== "function") throw storageUnsupported();
  const dir = await navigator.storage.getDirectory();
  const name = `studio-feature-${crypto.randomUUID()}.mp4`;
  const handle = await dir.getFileHandle(name, { create: true });
  let writer: FileSystemWritableFileStream | undefined;
  let finished = false;
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    if (typeof handle.createWritable !== "function") throw storageUnsupported();
    const track = await input.getPrimaryAudioTrack();
    if (!track || !await track.canDecode()) throw new Error("編集済みのMP3またはWAVを読み込めません。");
    const [channels, sampleRate] = await Promise.all([track.getNumberOfChannels(), track.getSampleRate()]);
    const bitrate = channels > 1 ? 160000 : 96000;
    // Mediabunny selects HE-AAC (SBR) at 24 kHz and below. Use AAC-LC
    // for these inputs while preserving the normal-rate path and channels.
    const outputSampleRate = sampleRate <= 24_000 ? 48_000 : sampleRate;
    const audioConfig = { numberOfChannels: channels, sampleRate: outputSampleRate, bitrate };
    const nativeAac = await canEncodeAudio("aac", audioConfig);
    if (!nativeAac) throw new DOMException("このブラウザーはAAC書き出しに対応していません。編集済み音源は保存されています。対応する端末で本編を書き出してください。", "NotSupportedError");
    const duration = await track.computeDuration();
    if (!Number.isFinite(duration) || duration < 1 || duration > 12 * 3600) throw new Error("1秒以上12時間以内の音源を選択してください。");
    const mix = args.bgm ? createQuietBgm(sampleRate, duration) : undefined;
    const canvas = await measureStage("video-draw", () => coverFrame(title, number, height, cover));
    const { gop, metadata } = await measureStage("video-encode", () => encodeStill(canvas, height, fps, videoBitrate, signal));
    canvas.width = canvas.height = 1;
    signal.throwIfAborted();
    writer = await handle.createWritable();
    const target = new StreamTarget(new WritableStream({
      write: chunk => writer!.write({ type: "write", position: chunk.position, data: chunk.data }),
    }));
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });
    const sound = new AudioSampleSource({ codec: "aac", bitrate,
      transform: outputSampleRate === sampleRate ? undefined : { sampleRate: outputSampleRate } });
    const picture = new EncodedVideoPacketSource("avc");
    output.addAudioTrack(sound);
    output.addVideoTrack(picture);
    await output.start();
    // Reuse a closed baseline AVC GOP. Its first IDR resets references at every boundary.
    let frameIndex = 0;
    const emitFrames = async (until: number) => {
      const endUs = Math.round(until * 1_000_000);
      while (frameTimestamp(frameIndex, fps) < endUs) {
        signal.throwIfAborted();
        const frame = gop[frameIndex % gopSize];
        const start = frameIndex / fps;
        const finish = Math.min(endUs / 1_000_000, (frameIndex + 1) / fps);
        await picture.add(new EncodedPacket(frame.data, frame.type, start, finish - start), frameIndex === 0 ? metadata : undefined);
        frameIndex++;
      }
    };
    let end = 0;
    let first: number | undefined;
    try {
      for await (const sample of new AudioSampleSink(track).samples()) {
        try {
          signal.throwIfAborted();
          first ??= sample.timestamp;
          sample.setTimestamp(sample.timestamp - first);
          end = Math.max(end, sample.timestamp + sample.duration);
          if (mix) {
            const planar = new Float32Array(sample.numberOfFrames * sample.numberOfChannels);
            const planes = Array.from({ length: sample.numberOfChannels }, (_, planeIndex) => {
              const data = planar.subarray(planeIndex * sample.numberOfFrames, (planeIndex + 1) * sample.numberOfFrames);
              sample.copyTo(data, { planeIndex, format: "f32-planar" });
              return data;
            });
            mix(planes, sample.numberOfFrames, Math.round(sample.timestamp * sampleRate));
            const mixed = new AudioSample({ data: planar, format: "f32-planar", numberOfChannels: planes.length,
              sampleRate, timestamp: sample.timestamp });
            try { await sound.add(mixed); } finally { mixed.close(); }
          } else await sound.add(sample);
          const boundary = Math.floor(end / 2) * 2;
          if (boundary > frameIndex / fps) {
            await emitFrames(boundary);
            onProgress(Math.min(0.99, boundary / duration));
          }
        } finally { sample.close(); }
      }
      if (!end) throw new Error("音声の有効なサンプルがありません。");
      await emitFrames(end);
      signal.throwIfAborted();
      await output.finalize();
      await writer.close();
      finished = true;
      onProgress(1);
      return { file: await handle.getFile(), duration: end, nativeAac };
    } catch (error) {
      await output.cancel().catch(() => {});
      throw error;
    }
  } finally {
    input.dispose();
    if (!finished) {
      await writer?.abort().catch(() => {});
      await dir.removeEntry(name).catch(() => {});
    }
  }
}
