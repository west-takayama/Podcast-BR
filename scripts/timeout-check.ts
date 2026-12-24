// 遅い回線・長い音声を、アプリの側から切ってしまわないか。止まったものは切り上げるか。
// 時計と回線は模したもの。GEMINI_MODULE で直す前の版を渡すと、同じ試験を比べられる。
import assert from "node:assert/strict";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";

const modulePath = process.env.GEMINI_MODULE ? pathToFileURL(process.env.GEMINI_MODULE).href : "../src/lib/gemini";
const { uploadEpisodeAudio, findClips } = await import(modulePath) as typeof import("../src/lib/gemini");
mock.timers.enable({ apis: ["setTimeout"] });

let kbps = 0, dropAt = Infinity, drops = 0, stallAt = Infinity, sends = 0;
class FakeXhr {
  timeout = 0; status = 0; responseText = "";
  upload: { onprogress?: (e: unknown) => void } = {};
  onload?: () => void; onerror?: () => void; onabort?: () => void; ontimeout?: () => void; onloadend?: () => void;
  private done = false;
  open() {} setRequestHeader() {}
  private end(event?: () => void) { if (this.done) return; this.done = true; event?.(); this.onloadend?.(); }
  abort() { this.end(() => this.onabort?.()); }
  send(body: ArrayBuffer) {
    sends++;
    if (this.timeout) setTimeout(() => this.end(() => this.ontimeout?.()), this.timeout);
    let loaded = 0;
    const step = () => {
      if (this.done || loaded >= stallAt) return;
      if (loaded >= dropAt) { if (--drops <= 0) dropAt = Infinity; return this.end(() => this.onerror?.()); }
      loaded = Math.min(body.byteLength, loaded + kbps * 125 * 5);
      this.upload.onprogress?.({ lengthComputable: true, loaded, total: body.byteLength });
      if (loaded < body.byteLength) return void setTimeout(step, 5000);
      this.status = 200; this.responseText = JSON.stringify({ file: { name: "files/m", uri: "https://mock/f", state: "ACTIVE" } });
      this.end(() => this.onload?.());
    };
    setTimeout(step, 5000);
  }
}
Object.assign(globalThis, { XMLHttpRequest: FakeXhr });

/** 時計を1秒ずつ進め、結論までの秒数を返す。 */
async function clock<T>(promise: Promise<T>, limit = 3600) {
  let result: { value?: T; error?: Error } | undefined;
  promise.then(value => { result = { value }; }, error => { result = { error }; });
  for (let seconds = 0; seconds <= limit; seconds++) {
    for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
    if (result) return { ...result, seconds };
    mock.timers.tick(1000);
  }
  return { error: new Error("結論なし"), seconds: limit };
}
const minutes = (count: number) => new ArrayBuffer(count * 60 * 4000);
const upload = () => clock(uploadEpisodeAudio("test-key", minutes(60), () => {}));

const failures: string[] = [];
async function check(name: string, run: () => Promise<string>) {
  try { console.log(`  ok   ${name} — ${await run()}`); } catch (error) { failures.push(name); console.log(`  FAIL ${name} — ${(error as Error).message.split("\n")[0]}`); }
}

await check("60分の回を上り 0.8Mbps で送り切る", async () => {
  kbps = 800;
  const { error, seconds } = await upload();
  assert.equal(error, undefined, `${seconds}秒で失敗: ${error?.message}`);
  return `${seconds}秒`;
});
await check("まったく進まなくなったら90秒で切り上げ、一度だけ送り直す", async () => {
  kbps = 800; stallAt = 3_000_000; sends = 0;
  const { error, seconds } = await upload();
  stallAt = Infinity;
  assert.equal(error?.name, "TimeoutError", `${seconds}秒 ${error?.message}`);
  assert.equal(sends, 2); assert.ok(seconds < 260, `${seconds}秒`);
  return `${sends}回、合わせて${seconds}秒`;
});
await check("止まっても、送り直しが通れば続く", async () => {
  kbps = 8000; stallAt = 3_000_000; sends = 0;
  setTimeout(() => { stallAt = Infinity; }, 60_000);
  const { error } = await upload();
  assert.equal(error, undefined, error?.message); assert.equal(sends, 2);
  return "2回目で成功";
});
await check("3回続けて切れても送り切る。4回目であきらめる", async () => {
  kbps = 8000; sends = 0; dropAt = 5_000_000; drops = 3;
  const { error } = await upload();
  assert.equal(error, undefined, error?.message); assert.equal(sends, 4);
  sends = 0; dropAt = 5_000_000; drops = 9;
  assert.match((await upload()).error?.message ?? "", /接続できません/); assert.equal(sends, 4);
  dropAt = Infinity; drops = 0;
  return "4回目で成功";
});
await check("取り消しはすぐ効き、送り直さない", async () => {
  kbps = 800; sends = 0;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10_000);
  const { error, seconds } = await clock(uploadEpisodeAudio("test-key", minutes(60), () => {}, undefined, controller.signal));
  assert.equal(error?.name, "AbortError"); assert.equal(sends, 1); assert.ok(seconds <= 11);
  return `${seconds}秒`;
});

const audio = (count: number) => ({ uri: "https://mock/f", name: "files/m", expiresAt: Date.now() + 1e9, bytes: count * 60 * 4000 });
let calls = 0, answerAfter = 0;
globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise((resolve, reject) => {
  calls++;
  init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
  if (answerAfter) setTimeout(() => resolve(Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"clips":[]}' }] } }] })), answerAfter * 1000);
})) as typeof fetch;
const analyze = (count: number) => clock(findClips({ apiKey: "test-key", model: "gemini-3-flash", audio: audio(count), durationSec: count * 60, onStatus() {} }));

await check("60分の分析に3分かかっても待つ", async () => {
  answerAfter = 180;
  const { error, seconds } = await analyze(60);
  assert.equal(error, undefined, `${seconds}秒で失敗: ${error?.message}`);
  return `${seconds}秒`;
});
for (const [count, expected] of [[10, 140], [60, 240], [180, 300]]) {
  await check(`${count}分の回に返事が来なければ ${expected}秒で止め、送り直さない`, async () => {
    answerAfter = 0; calls = 0;
    const { error, seconds } = await analyze(count);
    assert.equal(error?.name, "TimeoutError", error?.message);
    assert.ok(Math.abs(seconds - expected) <= 2, `${seconds}秒`);
    assert.equal(calls, 1, "課金の有無が分からない要求は自動で繰り返さない");
    return `${seconds}秒`;
  });
}
if (failures.length) { console.error(`${failures.length}件失敗`); process.exitCode = 1; } else console.log("OK: 送信と返事待ちの期限");
