// AI に聴かせる音声を作るための最小限の部品。
// 配信用の整音(ラウドネス・ノイズ・音量合わせ)は AUDIO が担うので、ここには無い。

/** 音量を控える間隔。 */
export const LEVEL_MS = 20;

/** RBJ のバイカッド・ローパス。間引く前の折り返し防止。ブロックをまたいで状態を保つ。 */
export class LowPassFilter {
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private readonly state: { x1: number; x2: number; y1: number; y2: number }[];

  constructor(sampleRate: number, numChannels: number, cutoffHz: number, q = 0.707) {
    const w0 = (2 * Math.PI * Math.min(cutoffHz, sampleRate * 0.45)) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = ((1 - cosW0) / 2) / a0;
    this.b1 = (1 - cosW0) / a0;
    this.b2 = ((1 - cosW0) / 2) / a0;
    this.a1 = (-2 * cosW0) / a0;
    this.a2 = (1 - alpha) / a0;
    this.state = Array.from({ length: numChannels }, () => ({ x1: 0, x2: 0, y1: 0, y2: 0 }));
  }

  process(channels: Float32Array[], length: number): void {
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c];
      const s = this.state[c];
      let { x1, x2, y1, y2 } = s;
      for (let i = 0; i < length; i++) {
        const x0 = ch[i];
        const y0 = this.b0 * x0 + this.b1 * x1 + this.b2 * x2 - this.a1 * y1 - this.a2 * y2;
        x2 = x1; x1 = x0; y2 = y1; y1 = y0;
        ch[i] = y0;
      }
      s.x1 = x1; s.x2 = x2; s.y1 = y1; s.y2 = y2;
    }
  }
}

/** 声とみなす音量の下限。測れる音が無ければ null。 */
export function voiceThreshold(levels: ArrayLike<number>): number | null {
  const sorted = Float32Array.from(levels).sort();
  let first = 0;
  // 完全な無音は環境音の見積もりに入れない
  while (first < sorted.length && sorted[first] <= 1e-6) first++;
  if (first >= sorted.length) return null;
  const floor = sorted[Math.min(first + Math.floor((sorted.length - first) * 0.1), sorted.length - 1)];
  // 無音部が完全に 0 の録音(ノイズゲート後など)では、環境音の見積もりが声の大きさになる。
  // 声よりはっきり小さいところまでに抑えないと、声ごと「間」に数えてしまう。
  const loud = sorted[Math.floor(sorted.length * 0.95)];
  return Math.max(Math.min(floor * 2, loud * 0.25), 1e-4);
}

/**
 * 話の切り替わり候補(一定以上の沈黙のあとに声が戻った位置)を拾う。
 *
 * AI が音声から読み取るチャプター時刻は数秒から十数秒ずれる。実際の間に寄せるための候補。
 * 環境音の大きさは最後まで聴かないと分からないので、途中では音量だけを控えておき、
 * 読み終えてから判定する。**読み直しは増えない。** 60分で18万個(1MBほど)の控えで済む。
 */
export class PauseFinder {
  private readonly frameLen: number;
  private readonly levels: number[] = [];
  private sum = 0;
  private count = 0;

  constructor(private readonly sampleRate: number) {
    this.frameLen = Math.max(1, Math.round((sampleRate * LEVEL_MS) / 1000));
  }

  push(samples: Float32Array, length: number): void {
    for (let i = 0; i < length; i++) {
      this.sum += samples[i] * samples[i];
      if (++this.count < this.frameLen) continue;
      this.levels.push(Math.sqrt(this.sum / this.count));
      this.sum = 0;
      this.count = 0;
    }
  }

  /** 20ミリ秒ごとの音量。切り抜きの始まりと終わりを、声の切れ目に合わせるのに使う。 */
  allLevels(): Float32Array { return Float32Array.from(this.levels); }

  /** 候補(秒)。多すぎると使えないので、間の長いものから maxCount 件を選ぶ。 */
  result(minSilenceSec = 0.6, maxCount = 60): number[] {
    const threshold = voiceThreshold(this.levels);
    if (threshold === null) return [];
    const minFrames = Math.max(1, Math.round((minSilenceSec * 1000) / LEVEL_MS));
    const found: { at: number; silence: number }[] = [];
    let silent = 0, started = false;
    this.levels.forEach((level, i) => {
      if (level <= threshold) { silent++; return; }
      if (started && silent >= minFrames) found.push({ at: (i * this.frameLen) / this.sampleRate, silence: silent });
      silent = 0;
      started = true;
    });
    return found.sort((a, b) => b.silence - a.silence).slice(0, maxCount).map(({ at }) => at).sort((a, b) => a - b);
  }
}
