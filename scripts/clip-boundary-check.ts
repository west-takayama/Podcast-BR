// 切り抜きの始まりと終わりが、言葉の途中にならないか。
// 声と間を模した音量の列で、AI の時刻がずれたときの切れ方を、寄せる前と後で数える。
import assert from "node:assert/strict";
import { snapClips } from "../src/modules/shorts/boundaries";
import { sourceClipRange } from "../src/modules/shorts/checkpoint";
import type { Clip } from "../src/lib/gemini";

let seed = 7;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const between = (low: number, high: number) => low + random() * (high - low);
const stamp = (sec: number) => `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
const FRAME = 0.02;

/** 文(1.5〜7秒)と間(0.25〜1.2秒)が交互に続く10分。文の中には、息継ぎより短いすき間もある。 */
function talk(noise: number) {
  const spans: { from: number; to: number }[] = [];
  for (let at = 0.8; at < 590;) { const to = at + between(1.5, 7); spans.push({ from: at, to }); at = to + between(0.25, 1.2); }
  const levels = new Float32Array(600 / FRAME);
  let span = 0;
  for (let i = 0; i < levels.length; i++) {
    const at = i * FRAME;
    while (span < spans.length && spans[span].to <= at) span++;
    const voiced = span < spans.length && at >= spans[span].from && (i % 37) > 3; // 0.08秒の途切れ
    levels[i] = voiced ? between(0.04, 0.2) : noise * between(0.6, 1.4);
  }
  return { spans, levels };
}
const clipOf = (start: number, end: number): Clip => ({ start: stamp(start), end: stamp(end), hook: "", why: "" });

for (const noise of [0, 0.002, 0.008]) {
  const { spans, levels } = talk(noise);
  const count = { before: { head: 0, tail: 0 }, after: { head: 0, tail: 0 } };
  const rounds = 400;
  for (let i = 0; i < rounds; i++) {
    const first = Math.floor(between(1, spans.length - 14)), last = first + 5 + Math.floor(random() * 4);
    // 本当の区切りから前後にずれ、秒の端数は切り捨てられて返ってくる
    const clip = clipOf(Math.max(0, spans[first].from + between(-0.8, 0.8)), spans[last].to + between(-0.8, 0.8));
    const [snapped] = snapClips([clip], levels, 600);
    for (const [name, value] of [["before", clip], ["after", snapped]] as const) {
      const { startSec, endSec } = sourceClipRange(value, { start: 0, end: 0 }, 600);
      // 語頭・語尾が 0.05 秒より多く欠けたら「途中で切れた」と数える
      if (spans.some(s => startSec > s.from + 0.05 && startSec < s.to - 0.05)) count[name].head++;
      if (spans.some(s => endSec > s.from + 0.05 && endSec < s.to - 0.05)) count[name].tail++;
    }
  }
  const rate = (n: number) => `${Math.round(n / rounds * 100)}%`;
  console.log(`  雑音 ${noise}: 言葉の途中から始まる ${rate(count.before.head)} → ${rate(count.after.head)}、途中で終わる ${rate(count.before.tail)} → ${rate(count.after.tail)}`);
  assert.ok(count.after.head <= rounds * 0.02 && count.after.tail <= rounds * 0.02, "寄せたあとは、ほぼ声の切れ目で切れる");
}

const { spans, levels } = talk(0.002);
const flat = new Float32Array(levels.length).fill(0.1);
const clip = clipOf(spans[3].from + 0.3, spans[10].to);
assert.deepEqual(snapClips([clip], flat, 600), [clip], "切れ目の無い録音では動かさない");
assert.deepEqual(snapClips([clip], undefined, 600), [clip]);
assert.deepEqual(snapClips([clip], new Float32Array(levels.length), 600), [clip], "無音だけの録音でも落ちない");
for (let at = 0; at < 560; at += 7) {
  const [{ trim }] = snapClips([clipOf(at, at + 38)], levels, 600);
  assert.ok(!trim || (trim.start >= -1.7 && trim.start <= 3 && trim.end >= -1 && trim.end <= 2.8), `動かすのは近くだけ ${JSON.stringify(trim)}`);
}
const [full] = snapClips([clipOf(100, 160)], levels, 600);
const range = sourceClipRange(full, { start: 0, end: 0 }, 600);
assert.ok(range.endSec - range.startSec <= 60.001, "60秒を超えない");
const closing = sourceClipRange(snapClips([clipOf(570, 599)], levels, 600)[0], { start: 0, end: 0 }, 600);
assert.ok(closing.endSec <= 600);
console.log("OK: 切り抜きの始まりと終わりを声の切れ目に合わせる");
