// 長い回の途中で切れたとき、済んだところから続けられるか。
//  A) 分析中に画面が閉じた → 変換も送信もやり直さない
//  B) 文章の前に閉じた → 再開すると文章だけ作る
//  C) 送った音声が Gemini 側から消えていた → 端末の音声から自動で送り直す
//  D) 返事待ちで圏外 → 戻るまで待ち、一度だけ頼み直す。有料の設定では頼み直さない
//  E) 文字起こしが長くて切れた → 途中までを残し、続きから作る
const assert = require("node:assert/strict");
const { answer, mockGemini, nav, openStudio, pick, run, phone, samples, toShorts } = require("./studio");

const done = page => page.getByRole("button", { name: /録音は準備で決まる/ }).first().waitFor({ timeout: 40000 });
const gone = { status: 403, json: { error: { code: 403, message: "You do not have permission to access the File mock or it may not exist.", status: "PERMISSION_DENIED" } } };
/** 変換した回数を、呼び出された Worker の数で数える。 */
const countWorkers = () => { const Original = Worker; window.workers = 0; window.Worker = class extends Original { constructor(...args) { super(...args); window.workers++; } }; };
const reopen = async page => {
  await page.reload();
  await page.getByRole("button", { name: "続きから再開する" }).click();
};
/** 課金方式を「後払い」にして開き直す。 */
const payAsYouGo = async page => {
  await page.evaluate(() => new Promise(resolve => {
    const r = indexedDB.open("podcast-br-budget-v1");
    r.onsuccess = () => {
      const tx = r.result.transaction("budget", "readwrite"), store = tx.objectStore("budget"), q = store.get("state");
      q.onsuccess = () => store.put({ entries: [], operating: [], actual: {}, ...q.result, settings: { taxPercent: 10, fxMarginPercent: 5, planned: 0, mode: "postpaid", usdJpy: 150 } }, "state");
      tx.oncomplete = () => { r.result.close(); resolve(); };
    };
  }));
  await page.evaluate(() => localStorage.setItem("podcast-br-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("podcast-br-settings")), model: "gemini-2.5-flash" })));
  await page.reload();
};
const seconds = value => `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;

run(async (browser, port) => {
  const scenario = async (name, handlers, body, models) => {
    const started = Date.now();
    const ctx = await browser.newContext(phone);
    try {
      await ctx.addInitScript(countWorkers);
      const log = await mockGemini(ctx, handlers, models);
      const { page, errors } = await openStudio(ctx, port);
      await body(page, log, ctx);
      assert.deepEqual(errors, []);
      console.log(`  ok   ${name} (${Math.round((Date.now() - started) / 1000)}秒)`);
    } catch (error) { failed.push(name); console.log(`  NG   ${name}: ${String(error.message).split("\n")[0]}`); } finally { await ctx.close(); }
  };
  const never = new Promise(() => {}), failed = [];
  await Promise.all([
    scenario("分析中に閉じた", { analysis: ({ count }) => count === 1 ? never : undefined }, async (page, log) => {
      await pick(page);
      await page.waitForFunction(() => window.workers === 1);
      while (!log.of("analysis").length) await page.waitForTimeout(50);
      await reopen(page); await done(page);
      assert.equal(log.uploads.length, 1, "the uploaded audio is reused after a reload");
      assert.equal(await page.evaluate(() => window.workers), 0, "the audio is not converted again");
      assert.equal(log.of("analysis").length, 2);
    }),
    scenario("文章の前に閉じた", { copy: ({ count }) => count === 1 ? never : undefined }, async (page, log) => {
      await pick(page);
      while (!log.of("copy").length) await page.waitForTimeout(50);
      await page.waitForTimeout(300); // 分析の控えが書き終わるのを待つ
      await reopen(page); await done(page);
      assert.deepEqual([log.uploads.length, log.of("analysis").length, log.of("copy").length], [1, 1, 2]);
    }),
    scenario("音声が消えていた", { analysis: ({ count }) => count === 1 ? gone : undefined }, async (page, log) => {
      await pick(page); await done(page);
      assert.deepEqual([log.uploads.length, log.of("analysis").length], [2, 2]);
      assert.equal(await page.evaluate(() => window.workers), 1, "resending needs no second conversion");
    }),
    // 何度送っても使えないなら、一度でやめて理由を伝える
    scenario("何度送っても使えない", { analysis: () => gone }, async (page, log) => {
      await pick(page);
      assert.match(await page.locator(".error").innerText({ timeout: 40000 }), /アクセスできません/);
      assert.deepEqual([log.uploads.length, log.of("analysis").length], [2, 2]);
    }),
    (async () => {
      let context, back = Infinity;
      await scenario("圏外", { analysis: async ({ count }) => {
        if (count > 1) { assert.ok(Date.now() >= back, "圏外のうちに頼み直した"); return; }
        await context.setOffline(true);
        setTimeout(() => { back = Date.now(); void context.setOffline(false); }, 6000);
        return "drop";
      } }, async (page, log, ctx) => {
        context = ctx;
        await pick(page);
        await page.getByText(/通信が切れました。つながるのを待って/).waitFor();
        await done(page);
        assert.deepEqual([log.uploads.length, log.of("analysis").length], [1, 2]);
      });
    })(),
    scenario("切れ続ける", { analysis: () => "drop" }, async (page, log) => {
      await pick(page);
      assert.match(await page.locator(".error").innerText({ timeout: 40000 }), /通信が切れました/);
      assert.equal(log.of("analysis").length, 2, "one automatic retry, then the choice is the user's");
      await page.getByRole("button", { name: "分析を再開する" }).waitFor();
    }),
    // 有料の設定では、課金されたか分からない要求を自動で繰り返さない
    scenario("有料の設定", { analysis: () => "drop" }, async (page, log) => {
      await payAsYouGo(page);
      await pick(page);
      assert.match(await page.locator(".error").innerText({ timeout: 40000 }), /通信が切れました/);
      assert.equal(log.of("analysis").length, 1, "a possibly billed request is never repeated on its own");
    }),
    // 混雑で別のモデルへ移った先でも同じ。課金が分からないまま、次のモデルへは頼まない
    scenario("有料の設定・移った先で切れた", { analysis: ({ model }) => model === "gemini-2.5-flash" ? { status: 503, json: { error: { message: "overloaded" } } } : "drop" }, async (page, log) => {
      await payAsYouGo(page);
      await pick(page);
      assert.match(await page.locator(".error").innerText({ timeout: 40000 }), /通信が切れました/);
      assert.equal(log.of("analysis").filter(request => request.model !== "gemini-2.5-flash").length, 1, "one possibly billed request, then the choice is the user's");
    }, ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-3.1-flash-lite"]),
    scenario("有料の設定・字幕で切れた", { captions: () => "drop" }, async (page, log) => {
      await payAsYouGo(page);
      await pick(page); await done(page); await toShorts(page);
      await page.getByRole("button", { name: "先に字幕を作って確認する" }).click();
      assert.match(await page.locator(".error").innerText({ timeout: 40000 }), /通信が切断されました/);
      assert.equal(log.of("captions").length, 1, "captions are not repeated on their own either");
    }),
    // 素材は18秒ほどなので、長さだけを長い回に見せかける
    scenario("文字起こしが切れた", { transcript: ({ count }) => {
      const all = { segments: Array.from({ length: 40 }, (_, i) => ({ time: seconds(i * 10), speaker: i % 2 ? "にし" : "たかやま", text: `発言${i}` })) };
      const text = JSON.stringify(all), at = i => text.indexOf(`{"time":"${seconds(i * 10)}"`);
      const reply = (from, to) => ({ ...answer(`{"segments":[${text.slice(at(from), at(to) + 30)}`) });
      if (count === 1) return { ...reply(0, 20), candidates: [{ ...reply(0, 20).candidates[0], finishReason: "MAX_TOKENS" }] };
      if (count <= 3) return "drop";
      return { segments: all.segments.slice(19) };
    } }, async (page, log) => {
      await pick(page); await done(page);
      await page.getByRole("button", { name: "文字起こしを作る" }).click();
      assert.match(await page.locator(".error").innerText({ timeout: 40000 }), /通信が切れました/);
      await page.getByText(/^20件の発言/).waitFor();
      // 控えは履歴にも残る
      const kept = await page.evaluate(() => new Promise(resolve => {
        const r = indexedDB.open("podcast-br");
        r.onsuccess = () => { const q = r.result.transaction("episodes").objectStore("episodes").getAll(); q.onsuccess = () => resolve(q.result[0]?.transcript?.length); };
      }));
      assert.equal(kept, 20, "the finished part is saved with the episode");
      assert.equal(log.uploads.length, 1);
    }),
  ]);
  assert.deepEqual(failed, []);
  console.log("OK: 閉じた画面・消えた音声・圏外・長い文字起こしからの続き");
});
