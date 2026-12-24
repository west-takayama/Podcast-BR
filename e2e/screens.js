// 4つの画面を全部開いて、押せるものを押す。
//  1) 例外・console.error・React の警告が出ない(「壊れている」の多くはコンソールにだけ出る)
//  2) 390px 幅で横にはみ出さない / 押すものが小さすぎない / 入力に名前がある
//  3) 消す操作は確認してから / 廃止した画面の記録を書き出せる
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { mockGemini, nav, openStudio, pick, toShorts, run, phone, samples } = require("./studio");

const measure = () => {
  const doc = document.documentElement;
  const vw = doc.clientWidth;

  // 横にはみ出している要素
  const over = [];
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const style = getComputedStyle(el);
    if (style.position === "fixed") continue;
    if (r.right > vw + 1 || r.left < -1) {
      // はみ出しの原因になっている最小の要素だけ拾う
      if (![...el.children].some((c) => {
        const cr = c.getBoundingClientRect();
        return cr.right > vw + 1 || cr.left < -1;
      })) {
        over.push({
          tag: el.tagName.toLowerCase(),
          cls: (el.className || "").toString().slice(0, 30),
          right: Math.round(r.right),
          text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28),
        });
      }
    }
  }

  // 小さすぎる操作対象
  const small = [];
  for (const el of document.querySelectorAll("button, a, select, input, label.drop, label.photo-pick, label.restore-pick")) {
    // チェックボックスは包んでいるラベル全体が的なので、そちらを測る
    const target = el.type === "checkbox" && el.closest("label") ? el.closest("label") : el;
    const r = target.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || !el.checkVisibility()) continue;
    if (getComputedStyle(el).visibility === "hidden") continue;
    if (r.height < 40 || r.width < 32) {
      small.push({
        tag: target.tagName.toLowerCase(),
        size: `${Math.round(r.width)}x${Math.round(r.height)}`,
        text: (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 24),
      });
    }
  }

  // 名前の無い入力
  const unlabeled = [];
  for (const el of document.querySelectorAll("input, select, textarea")) {
    const r = el.getBoundingClientRect();
    if ((r.width === 0 && r.height === 0) || !el.checkVisibility()) continue;
    if (el.type === "file") continue; // ラベルで包んでいる
    const id = el.id;
    const has =
      el.getAttribute("aria-label") ||
      el.getAttribute("aria-labelledby") ||
      (id && document.querySelector(`label[for="${id}"]`)) ||
      el.closest("label") ||
      el.getAttribute("placeholder");
    if (!has) unlabeled.push({ tag: el.tagName.toLowerCase(), type: el.type || "", cls: (el.className||"").slice(0,20) });
  }

  return {
    scrollX: doc.scrollWidth > vw,
    scrollWidth: doc.scrollWidth,
    vw,
    over: over.slice(0, 8),
    small: small.slice(0, 10),
    unlabeled: unlabeled.slice(0, 8),
  };
};


run(async (browser, port) => {
  const ctx = await browser.newContext({ ...phone, acceptDownloads: true, permissions: ["clipboard-read", "clipboard-write"] });
  const problems = new Set(), sizes = {};
  ctx.on("page", page => page.on("console", m => { if (m.type() === "error" || (m.type() === "warning" && /React|Warning/.test(m.text()))) problems.add("console: " + m.text().slice(0, 200)); }));
  // 本物の応答は部品が複数に分かれて返ることがある。その形で返す
  const twoParts = data => ({ candidates: [{ content: { parts: [{ text: "" }, { text: JSON.stringify(data) }] } }] });
  let copy = samples.copy;
  const log = await mockGemini(ctx, { ...Object.fromEntries(["analysis", "captions", "transcript", "topics"].map(kind => [kind, () => twoParts(samples[kind])])), copy: () => twoParts(copy) });
  const first = await ctx.newPage();
  first.on("pageerror", e => problems.add("例外: " + e.message));
  const check = async (page, name) => {
    await page.waitForTimeout(250);
    const m = await page.evaluate(measure);
    if (m.scrollX) problems.add(`${name}: 横にはみ出す(${m.scrollWidth}px) ${JSON.stringify(m.over)}`);
    for (const s of m.small) problems.add(`${name}: 押しにくい ${s.size}「${s.text}」`);
    for (const u of m.unlabeled) problems.add(`${name}: 名前の無い入力 ${JSON.stringify(u)}`);
    sizes[name] = (await page.evaluate(() => document.documentElement.scrollHeight / innerHeight)).toFixed(1);
  };
  await first.goto(`http://localhost:${port}/`);
  await check(first, "初回");
  // 初めての人が最初に入れるのは API キー。Drive より上に出る
  assert.ok(await first.evaluate(() => document.querySelector("input[type=password]").getBoundingClientRect().top < innerHeight), "the key field is on the first screen");
  assert.deepEqual(await first.locator("nav.tabs button").allInnerTexts(), ["作成", "ショート", "履歴", "設定"]);
  await first.close();

  const { page, errors } = await openStudio(ctx, port);
  await check(page, "作成(待機)");
  await nav(page, "ショート");
  await page.getByRole("button", { name: "作成へ" }).click();
  await pick(page);
  await page.getByRole("button", { name: /録音は準備で決まる/ }).waitFor();
  await check(page, "作成(完成)");
  // 手直しとコピー
  await page.getByRole("button", { name: "いい音って何?", exact: true }).click();
  await page.locator(".result-block").filter({ hasText: "今回の出演者" }).getByRole("button", { name: "✎ 入力" }).click();
  await page.getByRole("textbox", { name: "今回の出演者" }).fill("たかやま・にし");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("button", { name: "概要欄・チャプター・ハッシュタグをまとめてコピー" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "出演: たかやま・にし\n\n収録機材についての回です。\n準備の話をしました。\n\n【チャプター】\n00:00 収録機材の話\n\n#ポッドキャスト");
  // 文字起こしは送信済みの音声で作る
  await page.getByRole("button", { name: "文字起こしを作る" }).click();
  await page.getByText(/2件の発言/).waitFor();
  assert.equal(log.uploads.length, 1, "the transcript reuses the uploaded audio");
  // 作り直しても、文字起こしと手直しした出演者は残る。音声は送らない
  await page.getByRole("button", { name: "🔄 文章を作り直す" }).click();
  await page.getByText("★ 録音は準備で決まる").waitFor();
  assert.equal(log.of("copy").length, 2);
  assert.ok(log.of("copy").every(g => !g.parts.some(part => part.file_data)), "copy never re-sends audio");
  assert.match(log.of("copy")[1].text, /今回の出演者: たかやま・にし/);
  await page.getByText(/2件の発言/).waitFor();
  // 過去の回の題名にある数字が今回の文章に紛れたら、確認を促す
  assert.equal(await page.getByText("音声で確認できなかった表現があります").count(), 0);
  const pastEpisode = change => page.evaluate(change => new Promise((resolve, reject) => {
    const open = indexedDB.open("podcast-br");
    open.onsuccess = () => {
      const tx = open.result.transaction("episodes", "readwrite"), store = tx.objectStore("episodes");
      if (change === "add") store.put({ id: "past", createdAt: 1, fileName: "past.wav", durationSec: 60, removedSec: 0, chosenTitle: "27歳の転職", meta: { titles: ["27歳の転職"], description: "", chapters: [], hashtags: [], keywords: [] } });
      else store.delete("past");
      tx.oncomplete = () => { open.result.close(); resolve(); }; tx.onerror = reject;
    };
  }), change);
  await pastEpisode("add");
  await nav(page, "ショート"); await nav(page, "作成");
  copy = { ...samples.copy, titles: ["27歳の収録機材", ...samples.copy.titles.slice(1)] };
  await page.getByRole("button", { name: "🔄 文章を作り直す" }).click();
  await page.getByText("★ 27歳の収録機材").waitFor();
  assert.match(log.of("copy").at(-1).text, /27歳の転職/);
  assert.match(await page.getByRole("note").filter({ hasText: "音声で確認できなかった" }).innerText(), /27歳/);
  await pastEpisode("remove");
  await toShorts(page);
  await check(page, "ショート");

  await nav(page, "履歴");
  await page.locator(".history-main").first().click();
  await page.getByText(/2件の発言/).last().waitFor();
  await page.getByText("出演: たかやま・にし").last().waitFor();
  await page.getByText("MUSIC STUDIO", { exact: true }).click();
  await page.locator(".music-studio").waitFor();
  await check(page, "履歴(1件開く)");
  await page.getByText("次の回のお題を考える").click();
  await page.getByRole("button", { name: /お題を考えてもらう/ }).click();
  await page.locator(".idea").first().getByRole("button", { name: /次はこれ/ }).click();
  await page.locator(".plan-card").getByText("次のお題").waitFor();
  await page.locator(".plan-card").getByRole("button", { name: "消す" }).click();
  await page.locator(".plan-card").waitFor({ state: "detached" });
  // 消す前に確認する。やめれば残る
  await page.locator(".icon-btn").first().click();
  assert.match(await page.locator(".confirm").innerText(), /戻せません/);
  await page.locator(".confirm").getByRole("button", { name: "やめる" }).click();
  assert.equal(await page.locator(".history-head").count(), 1);
  await page.locator(".icon-btn").first().click();
  await page.locator(".confirm").getByRole("button", { name: "削除する" }).click();
  await page.locator(".history-head").waitFor({ state: "detached" });

  await nav(page, "設定");
  await page.getByText("Geminiの利用量と予算").click();
  await page.getByText(/2,000|2000/).first().waitFor();
  await check(page, "設定");
  // 廃止した画面の記録は、残っている端末にだけ出る。書き出しても消えない
  assert.equal(await page.getByText("以前の投稿・配信・分析の記録").count(), 0);
  assert.ok(!(await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name))).some(name => /publisher|spotify|analytics/.test(name)), "reading never creates a missing database");
  await page.evaluate(async () => {
    for (const [name, store, key, value] of [
      ["podcast-br-publisher", "studio", "state", { drafts: {}, deliveries: [{ id: "d1", state: "published" }] }],
      ["podcast-br-spotify", "packages", "episodes", { e1: { title: "本編", cover: new Blob(["x"]) } }],
    ]) await new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(store);
      request.onsuccess = () => { const tx = request.result.transaction(store, "readwrite"); tx.objectStore(store).put(value, key); tx.oncomplete = () => { request.result.close(); resolve(); }; tx.onerror = reject; };
    });
  });
  await nav(page, "作成"); await nav(page, "設定");
  for (const round of [1, 2]) {
    await page.getByText("以前の投稿・配信・分析の記録").click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "記録を書き出す" }).click()]);
    const saved = JSON.parse(fs.readFileSync(await download.path(), "utf8"));
    assert.equal(saved.schema, "bridge-radio.studio.legacy.v1");
    assert.equal(saved.publisher.deliveries[0].state, "published");
    assert.deepEqual(saved.spotify, { e1: { title: "本編", cover: null } });
    if (round === 1) { await nav(page, "作成"); await nav(page, "設定"); }
  }
  assert.deepEqual([...errors, ...problems], []);
  console.log("画面の長さ:", Object.entries(sizes).map(([name, size]) => `${name} ${size}`).join(" / "));
  console.log("OK: 4画面の巡回・寸法・手直し・文字起こし・お題・削除確認・旧記録の書き出し");
});
