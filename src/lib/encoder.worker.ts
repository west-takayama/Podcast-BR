// 音声・動画から AI に聴かせる MP3 を作る Web Worker。UI スレッドを止めない。
//
// ファイルはブロックごとに読む。全体を展開すると 60分ステレオで1GBを超え、
// スマホでは確実に落ちるため。元の素材は変更しない。
//
// 受信: { file, purpose: "ai" } / { file, purpose: "mp3-only", bitrate }
// 送信: { type:"progress", fraction } / { type:"done", ... } / { type:"error", message }

import { openAudio } from "./audio/source";
import { Mp3Stream, decimationFactor } from "./audio/mp3";
import { LowPassFilter, PauseFinder } from "./audio/speech";

const BLOCK_SECONDS = 10;
const AI_BITRATE_KBPS = 32;

type Request = { file: File; purpose: "ai" } | { file: File; purpose: "mp3-only"; bitrate: number };

/** モノラル 32kbps。1回の読み込みで、間の位置(チャプター補正用)も一緒に拾う。 */
async function forAi(file: File): Promise<void> {
  const reader = await openAudio(file, BLOCK_SECONDS, true);
  if (!(reader.durationSec > 0)) throw new Error("音声データが空です");
  const { sampleRate, numChannels } = reader;
  const factor = decimationFactor(sampleRate);
  const outRate = sampleRate / factor;
  // 間引く前に高い音を落とす。落とさないと低い音に化けて聞き取りを邪魔する。
  // 1段では新しい上限の少し上が素通りするので3段重ねる。声に要るのは 8kHz あたりまで。
  const antiAlias = factor > 1
    ? Array.from({ length: 3 }, () => new LowPassFilter(sampleRate, numChannels, outRate * 0.40)) : [];
  const pauses = new PauseFinder(outRate);
  const stream = new Mp3Stream(1, outRate, AI_BITRATE_KBPS);
  // ブロックの長さは読み手まかせ(デコーダ経由だと可変)なので、足りなければ広げる
  let mono = new Float32Array(Math.ceil((sampleRate * (BLOCK_SECONDS + 1)) / factor));
  let frames = 0;
  // 間引きの位相をブロックをまたいで保つ。0 に戻すと継ぎ目でサンプルが増減し、時刻がずれる
  let phase = 0;

  await reader.read(async (channels, length, fraction) => {
    for (const filter of antiAlias) filter.process(channels, length);
    const need = Math.ceil(length / factor) + 1;
    if (mono.length < need) mono = new Float32Array(need);
    let n = 0;
    if (numChannels === 1) {
      const ch = channels[0];
      for (let i = phase; i < length; i += factor) mono[n++] = ch[i];
    } else {
      const l = channels[0], r = channels[1];
      for (let i = phase; i < length; i += factor) mono[n++] = (l[i] + r[i]) * 0.5;
    }
    phase = (phase - length) % factor;
    if (phase < 0) phase += factor;
    frames += n;
    pauses.push(mono, n);
    await stream.write([mono], n);
    self.postMessage({ type: "progress", fraction });
  });

  const aiMp3 = await stream.finish();
  self.postMessage({ type: "done", aiMp3, durationSec: frames / outRate, pauses: pauses.result() }, [aiMp3]);
}

/** 音を変えずに MP3 にする(CONNECT の制作指示で使う)。 */
async function mp3Only(file: File, bitrate: number): Promise<void> {
  const reader = await openAudio(file, BLOCK_SECONDS, true);
  const stream = new Mp3Stream(Math.min(2, reader.numChannels), reader.sampleRate, bitrate);
  await reader.read((channels, length) => stream.write(channels.slice(0, 2), length));
  const mp3 = await stream.finish();
  self.postMessage({ type: "done", mp3 }, [mp3]);
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    await (data.purpose === "ai" ? forAi(data.file) : mp3Only(data.file, data.bitrate));
  } catch (error) {
    self.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
