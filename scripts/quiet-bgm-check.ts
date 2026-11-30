import assert from "node:assert/strict";
import { createQuietBgm } from "../src/lib/audio/quietBgm";

const rate = 48_000;
const seconds = 28;
const length = seconds * rate;
const voice = Float32Array.from({ length }, (_, i) => Math.sin(i * 2 * Math.PI * 310 / rate) * 0.32);
const whole = voice.slice();
const blocked = voice.slice();
createQuietBgm(rate, seconds)([whole], length, 0);
const mix = createQuietBgm(rate, seconds);
for (let i = 0; i < length; i += 1739) {
  const part = blocked.subarray(i, i + 1739);
  mix([part], part.length, i);
}
assert.deepEqual(blocked, whole, "loop and envelope must be independent of packet boundaries");
function gain(fromSec: number, untilSec: number) {
  let extra = 0, original = 0;
  for (let i = fromSec * rate; i < untilSec * rate; i++) {
    extra += (whole[i] - voice[i]) ** 2;
    original += voice[i] ** 2;
  }
  return 10 * Math.log10(extra / original);
}
assert.ok(Math.abs(gain(3, 24) - (-25)) < 1);
assert.ok(gain(0, 0.2) < -38);
assert.ok(gain(27.8, 28) < -38);
assert.ok(Math.abs(whole[12 * rate] - voice[12 * rate]) < 1e-5, "loop starts at zero");
const positive = new Float32Array(rate).fill(0.985);
const negative = new Float32Array(rate).fill(-0.985);
createQuietBgm(rate, 1)([positive, negative], rate, 0);
assert.ok(positive.every(v => Math.abs(v - 0.985) < 1e-6));
assert.ok(negative.every(v => Math.abs(v + 0.985) < 1e-6));
const silence = new Float32Array(rate);
createQuietBgm(rate, 1)([silence], rate, 0);
assert.ok(silence.every(v => v === 0));
console.log("OK: -25 dB, fade-in/out, phase-continuous blocks, stereo headroom and silence");
