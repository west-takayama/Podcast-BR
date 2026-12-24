// 長い回の途中で通信が切れたとき、どこからやり直すか。送り直しと頼み直しの回数も数える。
// 時計・回線・Gemini はすべて模したもの。GEMINI_MODULE で直す前の版を渡すと、同じ試験を比べられる。
import assert from "node:assert/strict";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import type { TranscriptSegment, UploadedAudio } from "../src/lib/gemini";

const modulePath = process.env.GEMINI_MODULE ? pathToFileURL(process.env.GEMINI_MODULE).href : "../src/lib/gemini";
const { uploadEpisodeAudio, findClips, generateTranscript, isAudioUsable } = await import(modulePath) as typeof import("../src/lib/gemini");
mock.timers.enable({ apis: ["setTimeout"] });
console.info = () => {};

let uploads = 0, uploadState = "ACTIVE";
class FakeXhr {
  status = 200; responseText = ""; upload = {};
  onload?: () => void; onloadend?: () => void;
  open() {} setRequestHeader() {} abort() {}
  send() {
    uploads++;
    this.responseText = JSON.stringify({ file: { name: `files/m${uploads}`, uri: `https://mock/f${uploads}`, state: uploadState } });
    queueMicrotask(() => { this.onload?.(); this.onloadend?.(); });
  }
}
Object.assign(globalThis, { XMLHttpRequest: FakeXhr });
type Step = () => Response;
const drop: Step = () => { throw new TypeError("Load failed"); };
const say = (data: unknown, finishReason = "STOP"): Step => () => Response.json({ candidates: [{ finishReason, content: { parts: [{ text: typeof data === "string" ? data : JSON.stringify(data) }] } }] });
const fail = (status: number, message: string): Step => () => Response.json({ error: { message } }, { status });
const state = (value: string): Step => () => Response.json({ state: value, uri: "https://mock/active" });
let steps: Step[] = [], polls = 0, prompts: string[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (url.includes(":generateContent")) prompts.push(String(init?.body)); else polls++;
  const step = steps.shift();
  assert.ok(step, "想定より多い通信");
  return step();
}) as typeof fetch;

async function settle<T>(promise: Promise<T>) {
  let result: { value?: T; error?: Error } | undefined;
  promise.then(value => { result = { value }; }, error => { result = { error }; });
  for (let seconds = 0; seconds < 900; seconds++) {
    for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
    if (result) return { ...result, seconds };
    mock.timers.tick(1000);
  }
  return { error: new Error("結論なし"), seconds: 900 };
}
const failures: string[] = [];
async function check(name: string, run: () => Promise<void>) {
  steps = []; polls = uploads = 0; prompts = []; uploadState = "ACTIVE";
  try { await run(); assert.equal(steps.length, 0, "使われなかった返事がある"); console.log(`  ok   ${name}`); }
  catch (error) { failures.push(name); console.log(`  FAIL ${name} — ${(error as Error).message.split("\n")[0]}`); }
}
const bytes = new ArrayBuffer(14_400_000);
const audio: UploadedAudio = { uri: "https://mock/f", name: "files/m", expiresAt: Date.now() + 1e9, bytes: bytes.byteLength };

await check("送ったあとの状態確認が何度かつまずいても、送り直さない", async () => {
  uploadState = "PROCESSING";
  steps = [drop, fail(503, "busy"), state("PROCESSING"), drop, state("ACTIVE")];
  const { value, error } = await settle(uploadEpisodeAudio("k", bytes, () => {}));
  assert.equal(error, undefined, error?.message); assert.equal(uploads, 1); assert.equal(value?.uri, "https://mock/active");
});
await check("状態確認が続けて通らなければ、いつまでも繰り返さない", async () => {
  uploadState = "PROCESSING"; steps = Array.from({ length: 6 }, () => drop);
  const { error } = await settle(uploadEpisodeAudio("k", bytes, () => {}));
  assert.ok(error); assert.equal(polls, 6);
});
await check("送り終えた控えがあれば、確認から続ける。消えていれば送り直す", async () => {
  uploadState = "PROCESSING"; steps = [state("ACTIVE")];
  const sent: UploadedAudio = { ...audio, pending: true };
  assert.equal(isAudioUsable(sent), false);
  const { value } = await settle(uploadEpisodeAudio("k", bytes, () => {}, undefined, undefined, undefined, undefined, { sent }));
  assert.equal(uploads, 0); assert.equal(isAudioUsable(value), true);
  let kept: UploadedAudio | undefined;
  steps = [fail(403, "You do not have permission to access the File m"), state("ACTIVE")];
  await settle(uploadEpisodeAudio("k", bytes, () => {}, undefined, undefined, undefined, undefined, { sent, onSent: value => { kept = value; } }));
  assert.equal(uploads, 1); assert.equal(kept?.pending, true);
});
const analyze = () => settle(findClips({ apiKey: "k", model: "gemini-3-flash", audio, durationSec: 3600, onStatus() {} }));
await check("返事を待つ間に切れたら、一度だけ頼み直す", async () => {
  steps = [drop, say({ clips: [] })];
  assert.equal((await analyze()).error, undefined);
  steps = [drop, drop];
  assert.match((await analyze()).error?.message ?? "", /通信が切れました/);
});
await check("送った音声が消えていたら、送り直せば直る失敗として伝える", async () => {
  steps = [fail(403, "You do not have permission to access the File m or it may not exist.")];
  assert.equal((await analyze()).error?.constructor.name, "AudioUnavailableError");
});

const line = (minute: number, text = `発言${minute}`): TranscriptSegment => ({ time: `${String(minute).padStart(2, "0")}:00`, speaker: minute % 2 ? "にし" : "たかやま", text });
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => line(from + i));
/** 最後の発言の途中で切れた返事。 */
const cutOff = (segments: TranscriptSegment[]) => JSON.stringify({ segments: [...segments, { time: "99:00", speaker: "たかやま", text: "途中まで" }] }).slice(0, -12);
let kept: TranscriptSegment[][] = [];
const transcribe = (extra: object = {}) => settle(generateTranscript({ apiKey: "k", model: "gemini-3-flash", audio, onStatus() {}, onPartial: segments => { kept.push(segments); }, ...extra }));
await check("書き起こしが途中で切れたら、最後の発言から続きを頼んで1本にする", async () => {
  kept = [];
  steps = [say(cutOff(lines(0, 30)), "MAX_TOKENS"), say(cutOff(lines(30, 50)), "MAX_TOKENS"), say({ segments: lines(50, 59) })];
  const { value, error } = await transcribe();
  assert.equal(error, undefined, error?.message);
  assert.deepEqual(value, lines(0, 59), "抜けも重なりも無い");
  assert.deepEqual(kept.map(part => part.length), [31, 51]);
  assert.match(prompts[1], /30:00 に始まる発言から/); assert.match(prompts[1], /話者の呼び名を揃える: たかやま、にし/);
});
await check("収まる回は1回だけ頼む", async () => {
  steps = [say({ segments: lines(0, 59) })];
  assert.equal((await transcribe()).value?.length, 60); assert.equal(prompts.length, 1);
});
await check("続きが失敗しても途中までを残し、次はそこから始める", async () => {
  kept = []; steps = [say(cutOff(lines(0, 30)), "MAX_TOKENS"), drop, drop];
  assert.ok((await transcribe()).error); assert.equal(kept[0].length, 31);
  prompts = []; steps = [say({ segments: lines(30, 59) })];
  assert.deepEqual((await transcribe({ resume: kept[0] })).value, lines(0, 59));
  assert.match(prompts[0], /30:00 に始まる発言から/);
});
await check("前の部分を繰り返して返しても混ぜない。進まなければ止める", async () => {
  steps = [say(cutOff(lines(0, 30)), "MAX_TOKENS"), say({ segments: lines(0, 59) })];
  assert.deepEqual((await transcribe()).value, lines(0, 59));
  prompts = []; steps = [say(cutOff(lines(0, 30)), "MAX_TOKENS"), say(cutOff(lines(0, 30)).replace("99:00", "00:10"), "MAX_TOKENS")];
  assert.match((await transcribe()).error?.message ?? "", /30:00までで止まりました/); assert.equal(prompts.length, 2);
});
if (failures.length) { console.error(`${failures.length}件失敗`); process.exitCode = 1; } else console.log("OK: 通信切れからの復帰と、長い書き起こしの続き");
