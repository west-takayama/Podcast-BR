// 生成がうまくいかないときの粘り方と、記録。
//  A) 返しきれない → 項目を減らしてもう一度だけ。音声は送り直さない
//  B) 混雑・上限 → 減らしても解決しないので投げ直さない。別のモデルや待ち時間で対処する
//  C) 1日の上限は待たせない
const assert = require("node:assert/strict");
const { answer, mockGemini, nav, openStudio, pick, run, phone, samples } = require("./studio");

const quota = (message, details = []) => ({ status: 429, json: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message, details } } });
const perMinute = quota("Quota exceeded for quota metric 'Generate Content API requests per minute'", [
  { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel" }] },
  { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "6s" }]);
const perDay = quota("You exceeded your quota: GenerateRequestsPerDayPerProjectPerModel");
const busy = { status: 503, json: { error: { code: 503, message: "overloaded", status: "UNAVAILABLE" } } };
const truncated = answer(JSON.stringify(samples.analysis).slice(0, 12));
const partly = answer(JSON.stringify(samples.analysis).slice(0, JSON.stringify(samples.analysis).indexOf("episodeFacts") - 2));
const done = page => page.getByRole("button", { name: /録音は準備で決まる/ }).waitFor({ timeout: 60000 });

run(async (browser, port) => {
  const scenario = async (handlers, body, models) => {
    const ctx = await browser.newContext({ ...phone, permissions: ["clipboard-read", "clipboard-write"] });
    try {
      const log = await mockGemini(ctx, handlers, models);
      const { page, errors } = await openStudio(ctx, port);
      await body(page, log);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  };
  let limited; // 上限に当たった時刻
  await Promise.all([
    // 候補だけ返って切れた → 候補は使う。頼み直さず、文章は音声から作る
    scenario({ analysis: () => partly }, async (page, log) => {
      await pick(page); await done(page);
      assert.deepEqual(log.generations.map(g => g.kind), ["analysis", "copy"]);
      assert.ok(log.of("copy")[0].parts.some(part => part.file_data));
      await page.getByText("ショートの候補 2本").waitFor();
    }),
    scenario({ analysis: ({ text }) => text.includes("episodeFacts") ? truncated : undefined }, async (page, log) => {
      await pick(page); await done(page);
      assert.deepEqual(log.generations.map(g => g.kind), ["analysis", "analysis", "copy"]);
      assert.equal(log.uploads.length, 1, "the smaller request reuses the uploaded audio");
      assert.ok(log.of("copy")[0].parts.some(part => part.file_data), "without facts, copy is grounded in the audio itself");
    }),
    scenario({ analysis: () => truncated }, async (page, log) => {
      await pick(page);
      const text = await page.locator(".error").innerText();
      assert.match(text, /自動でもう一度試しました/); assert.match(text, /準備済みの音声/);
      assert.equal(log.of("analysis").length, 2);
      // 続きは、音声を送り直さずにやり直せる
      await page.getByRole("button", { name: "分析を再開する" }).waitFor();
      assert.equal(log.uploads.length, 1);
      await nav(page, "設定");
      const record = page.locator("details").filter({ hasText: "うまくいかなかった記録" });
      await record.locator("summary").click();
      await record.getByRole("button", { name: "記録をコピー" }).click();
      assert.match(await page.evaluate(() => navigator.clipboard.readText()), /結果が読めない/);
    }),
    scenario({ analysis: () => busy }, async (page, log) => {
      await pick(page);
      assert.match(await page.locator(".error").innerText({ timeout: 90000 }), /混雑/);
      assert.ok(log.of("analysis").every(g => g.text.includes("episodeFacts")), "a busy server is not asked for less");
    }),
    // 既定のモデルだけ上限 → 待たずに別のモデルで通る
    scenario({ analysis: ({ model }) => model === "gemini-3.5-flash" ? perMinute : undefined }, async (page, log) => {
      await pick(page); const started = Date.now(); await done(page);
      assert.ok(Date.now() - started < 8000, "an unused model needs no waiting");
      assert.ok(new Set(log.of("analysis").map(g => g.model)).size === 2);
    }, ["gemini-3.5-flash", "gemini-3-flash"]),
    // 全部のモデルが上限 → 言われた秒数だけ待って、自動で一度だけ試し直す
    scenario({ copy: () => Date.now() - (limited ??= Date.now()) < 6000 ? perMinute : undefined }, async (page, log) => {
      const started = Date.now();
      await pick(page); await done(page);
      const sec = (Date.now() - started) / 1000;
      assert.ok(sec > 5 && sec < 25, `waits as long as the server says: ${sec}`);
      assert.equal(log.of("copy").filter(g => g.model === log.of("copy").at(-1).model).length, 2, "one automatic retry");
    }),
    scenario({ copy: () => perDay }, async (page, log) => {
      await pick(page);
      const text = await page.locator(".error").innerText();
      assert.match(text, /1日/); assert.doesNotMatch(text, /1分ほど待って/);
      assert.equal(log.of("copy").length, 1, "a daily limit is not retried");
      // 文章だけ失敗しても、ショートの候補は使える
      await page.getByRole("button", { name: "ショートを作る →" }).waitFor();
      await page.getByRole("button", { name: "タイトル・概要欄を作る" }).waitFor();
    }),
  ]);
  console.log("OK: 返しきれない・混雑・上限(1分/1日)の扱いと記録");
});
