// 圧縮した音声が、元と1サンプルも違わずに戻るか。
// 戻すのは、この試験だけの読み取り処理と、あれば ffmpeg(他人の実装)の両方。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { encodeFlac, flacFromWav } from "../src/lib/audio/flac";

function decode(flac: Uint8Array): Int16Array {
  let at = 0;
  const bit = () => (flac[at >> 3] >> (7 - (at++ & 7))) & 1;
  const read = (n: number) => { let v = 0; while (n--) v = v * 2 + bit(); return v; };
  assert.equal(read(32), 0x664c6143); read(32); read(80);
  read(28); const total = read(36); read(128);
  const out = new Int16Array(total);
  for (let start = 0; start < total;) {
    assert.equal(read(16), 0xfff8); const code = read(4); read(12);
    const lead = read(8); for (let mask = 0x40; lead & 0x80 && lead & mask; mask >>= 1) read(8);
    const size = code === 7 ? read(16) + 1 : 4096; read(8);
    const order = read(7) & 7; read(1);
    const value: number[] = [];
    for (let i = 0; i < order; i++) value.push(read(16) << 16 >> 16);
    read(2); const partitions = read(4);
    for (let part = 0; part < 1 << partitions; part++) {
      const k = read(4);
      while (value.length < (part + 1) * (size >> partitions)) {
        let q = 0; while (!bit()) q++;
        const u = q * 2 ** k + read(k), n = value.length;
        const [a, b, c, d] = [value[n - 1], value[n - 2], value[n - 3], value[n - 4]];
        const guess = [0, a, 2 * a - b, 3 * a - 3 * b + c, 4 * a - 6 * b + 4 * c - d][order];
        value.push(guess + (u % 2 ? -(u + 1) / 2 : u / 2));
      }
    }
    out.set(value, start); start += size;
    at = Math.ceil(at / 8) * 8; read(16);
  }
  return out;
}
const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const same = (a: Int16Array, b: Int16Array) => a.length === b.length && a.every((v, i) => v === b[i]);
let seed = 5; const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const make = (n: number, f: (i: number) => number) => Int16Array.from({ length: n }, (_, i) => Math.round(f(i)));
const cases: Record<string, Int16Array> = {
  無音: make(9000, () => 0),
  最大音量の雑音: make(20_000, () => (random() * 2 - 1) * 32767),
  "上下に振り切る音": make(10_000, i => i % 2 ? 32767 : -32768),
  低い音: make(48_000, i => Math.sin(i / 20) * 12_000 + random() * 40),
  "1サンプル": make(1, () => -5), "3サンプル": make(3, i => i * 100), "区切りちょうど": make(8192, i => i % 300), "区切り+1": make(8193, i => i % 300),
  "130区切り": make(4096 * 130 + 7, i => Math.sin(i / 9) * 3000),
};
// 高さと強さが揺れる倍音に、息の雑音と間を入れる。ファイルは読まない(CI には手元の素材が無い)
cases["声に似せた音"] = make(16_000 * 18, i => {
  const t = i / 16_000, talking = t % 1.7 < 1.35 ? Math.sin(Math.PI * (t % 0.22) / 0.22) : 0, pitch = 2 * Math.PI * (130 * t + 6 * Math.sin(t * 2.1));
  return talking * (Math.sin(pitch) * 5000 + Math.sin(pitch * 2) * 2600 + Math.sin(pitch * 5) * 900) + (random() - 0.5) * 60;
});
for (const [name, samples] of Object.entries(cases)) {
  const flac = encodeFlac(samples, 16_000);
  assert.ok(same(decode(flac), samples), `${name}: 元に戻らない`);
  if (ffmpeg) {
    const { stdout, stderr, status } = spawnSync("ffmpeg", ["-v", "error", "-err_detect", "crccheck+explode", "-i", "pipe:0", "-f", "s16le", "pipe:1"], { input: flac, maxBuffer: 1 << 26 });
    assert.equal(status, 0, stderr.toString()); assert.equal(stderr.toString(), "");
    assert.ok(same(new Int16Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength)), samples), `${name}: ffmpeg で元に戻らない`);
  }
  console.log(`  ok   ${name} ${samples.length * 2} → ${flac.length} バイト`);
}
assert.equal(flacFromWav(new ArrayBuffer(100)), null, "WAV でなければ触らない");
console.log(`OK: 音を変えない圧縮${ffmpeg ? "(ffmpeg でも確認)" : "(ffmpeg なし)"}`);
