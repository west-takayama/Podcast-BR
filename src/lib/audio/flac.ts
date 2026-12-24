// 字幕用の短い音声を、音を1サンプルも変えずに小さくする(FLAC)。
//
// 端末の中では WAV のまま扱い、Gemini へ送る直前にだけ使う。声では4〜5割ほど減る。
// 予測は固定の式だけを使う。係数を計算する方式との差は声で数%しかなく、そのぶん短く速い。

const BLOCK = 4096;

const crcTable = (bits: 8 | 16, polynomial: number) => Uint16Array.from({ length: 256 }, (_, value) => {
  let crc = value << (bits - 8);
  for (let i = 0; i < 8; i++) crc = crc & (1 << (bits - 1)) ? (crc << 1) ^ polynomial : crc << 1;
  return crc & (bits === 8 ? 0xff : 0xffff);
});
const CRC8 = crcTable(8, 0x07), CRC16 = crcTable(16, 0x8005);

class BitWriter {
  private bytes: Uint8Array;
  length = 0;
  private hold = 0;
  private count = 0;
  constructor(size: number) { this.bytes = new Uint8Array(size); }
  /** 24ビットまで。 */
  put(value: number, bits: number) {
    this.hold = (this.hold << bits) | (value & ((1 << bits) - 1));
    this.count += bits;
    while (this.count >= 8) {
      this.count -= 8;
      if (this.length === this.bytes.length) { const grown = new Uint8Array(this.length * 2); grown.set(this.bytes); this.bytes = grown; }
      this.bytes[this.length++] = this.hold >>> this.count;
      this.hold &= (1 << this.count) - 1;
    }
  }
  zeros(count: number) { for (; count > 16; count -= 16) this.put(0, 16); this.put(0, count); }
  align() { if (this.count) this.put(0, 8 - this.count); }
  slice(from = 0) { return this.bytes.subarray(from, this.length); }
}

/** 残差の書き方。並びを 2^partitions 個に分け、それぞれに合う桁数で書く。 */
function planResidual(residual: Int32Array, order: number, size: number) {
  let partitions = 0;
  while (partitions < 6 && size % (2 << partitions) === 0 && size >> (partitions + 1) > order) partitions++;
  let sums = new Float64Array(1 << partitions);
  for (let i = order, length = size >> partitions; i < size; i++) sums[Math.floor(i / length)] += residual[i] < 0 ? -2 * residual[i] - 1 : 2 * residual[i];
  let best = { bits: Infinity, partitions: 0, parameters: [] as number[] };
  for (; partitions >= 0; partitions--) {
    const length = size >> partitions, parameters: number[] = [];
    let bits = 0;
    sums.forEach((sum, part) => {
      const count = part === 0 ? length - order : length;
      const parameter = Math.min(14, Math.max(0, Math.floor(Math.log2(sum / Math.max(1, count) * 0.7 + 1))));
      parameters.push(parameter);
      bits += 4 + count * (parameter + 1) + sum / 2 ** parameter;
    });
    if (bits < best.bits) best = { bits, partitions, parameters };
    sums = sums.filter((_, i) => i % 2 === 0).map((sum, i) => sum + (sums[i * 2 + 1] ?? 0));
  }
  return best;
}

export function encodeFlac(samples: Int16Array, sampleRate: number): Uint8Array {
  const out = new BitWriter(samples.length + 8192);
  for (const byte of [0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]) out.put(byte, 8); // "fLaC" と STREAMINFO
  out.put(BLOCK, 16); out.put(BLOCK, 16); out.put(0, 24); out.put(0, 24);
  out.put(sampleRate >> 4, 16); out.put(sampleRate & 15, 4); out.put(0, 3); out.put(15, 5);
  out.put(0, 4); out.put(samples.length >>> 16, 16); out.put(samples.length & 0xffff, 16);
  for (let i = 0; i < 16; i++) out.put(0, 8); // MD5 は省略できる
  const orders = Array.from({ length: 5 }, () => new Int32Array(BLOCK));

  for (let start = 0, frame = 0; start < samples.length; start += BLOCK, frame++) {
    const size = Math.min(BLOCK, samples.length - start), head = out.length;
    out.put(0xfff8, 16);
    out.put(size === BLOCK ? 12 : 7, 4); out.put(0, 4); // 標本化周波数は STREAMINFO の値
    out.put(0, 4); out.put(4, 3); out.put(0, 1); // モノラル・16ビット
    if (frame < 0x80) out.put(frame, 8);
    else if (frame < 0x800) { out.put(0xc0 | frame >> 6, 8); out.put(0x80 | frame & 63, 8); }
    else { out.put(0xe0 | frame >> 12, 8); out.put(0x80 | frame >> 6 & 63, 8); out.put(0x80 | frame & 63, 8); }
    if (size !== BLOCK) out.put(size - 1, 16);
    let crc = 0;
    for (const byte of out.slice(head)) crc = CRC8[crc ^ byte];
    out.put(crc, 8);

    // 直前の並びから次を予測し、外れたぶんだけを書く。外れがいちばん小さい次数を選ぶ
    let order = 0, least = Infinity;
    for (let i = 0; i < size; i++) orders[0][i] = samples[start + i];
    for (let k = 0; k < orders.length && k < size; k++) {
      const from = orders[k - 1], to = orders[k];
      let sum = 0;
      if (k) for (let i = k; i < size; i++) to[i] = from[i] - from[i - 1];
      for (let i = k; i < size; i++) sum += Math.abs(to[i]);
      if (sum < least) { least = sum; order = k; }
    }
    const plan = planResidual(orders[order], order, size);
    out.put(8 | order, 7); out.put(0, 1);
    for (let i = 0; i < order; i++) out.put(samples[start + i], 16);
    out.put(0, 2); out.put(plan.partitions, 4);
    const residual = orders[order], length = size >> plan.partitions;
    plan.parameters.forEach((parameter, part) => {
      out.put(parameter, 4);
      for (let i = part === 0 ? order : part * length; i < (part + 1) * length; i++) {
        const value = residual[i] < 0 ? -2 * residual[i] - 1 : 2 * residual[i];
        out.zeros(value >>> parameter); out.put(1, 1);
        if (parameter) out.put(value, parameter);
      }
    });
    out.align();
    crc = 0;
    for (const byte of out.slice(head)) crc = (crc << 8 ^ CRC16[crc >> 8 ^ byte]) & 0xffff;
    out.put(crc, 16);
  }
  return out.slice().slice(); // 余分に確保したぶんを手放す
}

/** 16ビット・モノラルの WAV だけを FLAC にする。それ以外と、小さくならないものは null。 */
export function flacFromWav(wav: ArrayBuffer): Uint8Array | null {
  if (wav.byteLength <= 44 || wav.byteLength % 2) return null;
  const view = new DataView(wav);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(36) !== 0x64617461 || view.getUint16(20, true) !== 1 ||
      view.getUint16(22, true) !== 1 || view.getUint16(34, true) !== 16 || view.getUint32(40, true) !== wav.byteLength - 44) return null;
  const flac = encodeFlac(new Int16Array(wav, 44), view.getUint32(24, true));
  return flac.byteLength < wav.byteLength ? flac : null;
}
