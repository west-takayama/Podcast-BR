// いまの公開版で作ったデータが、新しい版に切り替えても残るか。元へ戻しても読めるか。
//   PREVIOUS_DIST=<公開版の dist> node migration.js
const assert = require("node:assert/strict");
const { createReadStream, statSync, readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { resolve, extname, sep } = require("node:path");
const { mockGemini, nav, run, phone, speech } = require("./studio");

const previous = process.env.PREVIOUS_DIST && resolve(process.env.PREVIOUS_DIST), next = resolve(__dirname, "..", "dist");
if (!previous) { console.log("OK (省略): PREVIOUS_DIST に公開版の dist を渡すと、切り替えを確かめます"); process.exit(0); }
const types = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".json": "application/json", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml" };
let active = previous;
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname, file = resolve(active, "." + (path === "/" ? "/index.html" : path));
  try { if (!file.startsWith(active + sep) || !statSync(file).isFile()) throw new Error(); } catch { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  createReadStream(file).pipe(res);
});

run(async browser => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const ctx = await browser.newContext({ ...phone, acceptDownloads: true });
    const log = await mockGemini(ctx);
    const page = await ctx.newPage(), errors = [];
    page.on("pageerror", e => errors.push(e.message)); page.on("dialog", d => d.accept());
    await page.goto("http://localhost:" + server.address().port);
    await page.evaluate(async audio => {
      localStorage.setItem("podcast-br-settings", JSON.stringify({ apiKey: "AIzaSYNTHETIC", savedAt: 1700000000000, model: "gemini-3-flash", accentColor: "#00aaff", mono: false, bitrate: 128, lastCast: "前回の人",
        dsp: { highPass: true, noiseReduction: true, trimSilence: true }, prompt: { showName: "合成ラジオ", generateSocial: true, tone: "friendly", titleStyle: "curiosity", descriptionLength: 500 } }));
      const wav = new Blob([Uint8Array.from(atob(audio), c => c.charCodeAt(0))], { type: "audio/wav" });
      const open = (name, make) => new Promise((resolve, reject) => { const r = indexedDB.open(name); r.onupgradeneeded = () => make?.(r.result); r.onsuccess = () => resolve(r.result); r.onerror = reject; });
      const put = (db, store, value, key) => new Promise((resolve, reject) => { const tx = db.transaction(store, "readwrite"); tx.objectStore(store).put(value, key); tx.oncomplete = resolve; tx.onabort = reject; });
      const db = await open("podcast-br");
      const meta = { titles: ["旧版の回", "別案"], description: "旧版の説明", showNotes: "旧ノート", chapters: [{ time: "00:00", label: "導入" }], hashtags: ["#旧"], transcriptSummary: "旧要約", keywords: ["旧"], clips: [{ start: "00:00", end: "00:05", hook: "旧候補", why: "w" }], social: { x: "旧X文", instagram: "旧IG文", newsletter: "旧メール" } };
      await put(db, "episodes", { id: "old-1", createdAt: 1700000000000, fileName: "old.wav", durationSec: 36, removedSec: 0, meta, chosenTitle: "旧版の回", audio: wav, transcript: [{ time: "00:01", speaker: "A", text: "旧版の発言" }], cast: "旧出演者" });
      await put(db, "pending", { id: "current", createdAt: 1700000100000, fileName: "途中.mp3", outputName: "x.mp3", fileInfo: "", durationSec: 36, removedSec: 0, pauses: [], mp3: wav, aiMp3: wav, report: { anything: true }, cast: "途中の人" });
      db.close();
      for (const [name, store, key, value] of [["podcast-br-publisher", "studio", "state", { drafts: { a: {} }, deliveries: [{ id: "d" }] }],
        ["podcast-br-video-features", "features", "episodes", { "old-1": { episodeId: "old-1", selected: true, title: "旧版の本編", number: "7", plannedAt: "", handoff: "published", youtubeId: "abcdefghijk" } }]]) {
        const other = await open(name, d => d.createObjectStore(store)); await put(other, store, value, key); other.close();
      }
    }, readFileSync(speech).toString("base64"));
    const swap = async target => {
      active = target;
      await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.ready;
        await reg.update();
        for (let i = 0; !reg.waiting && i < 60; i++) await new Promise(r => setTimeout(r, 250));
        if (!reg.waiting) throw new Error("the new version must wait for approval");
        const changed = new Promise(r => navigator.serviceWorker.addEventListener("controllerchange", r, { once: true }));
        reg.waiting.postMessage({ type: "skip-waiting" }); await changed;
      });
      await page.reload();
    };
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    assert.ok(await page.locator("nav.tabs button").count() > 4, "starts on the published version");
    await swap(next);
    assert.equal(await page.locator("nav.tabs button").count(), 4);

    // 途中で止まった回を引き継ぐ
    await page.getByText("途中.mp3").waitFor();
    await page.getByRole("button", { name: "この素材で続ける" }).click();
    await page.getByRole("button", { name: "続きから再開する" }).click();
    await page.getByRole("button", { name: /録音は準備で決まる/ }).first().waitFor({ timeout: 60000 });
    assert.match(log.of("copy")[0].text, /今回の出演者: 途中の人/);
    assert.match(log.of("copy")[0].text, /番組名: 合成ラジオ/);
    // 履歴の中身
    await nav(page, "履歴");
    await page.locator(".history-main").filter({ hasText: "旧版の回" }).click();
    for (const text of ["出演: 旧出演者", "旧版の説明", "旧ノート", "旧要約", "本編 第7回「旧版の本編」"]) await page.getByText(text, { exact: true }).last().waitFor();
    await page.getByText("以前に作ったSNS告知文").click();
    await page.getByText("旧IG文").waitFor();
    // 回番号を直しても、旧版の公開記録は残る
    const { setEpisode } = require("./studio");
    await setEpisode(page, "8", "旧版の本編");
    const read = (name, store, key) => page.evaluate(([name, store, key]) => new Promise(resolve => { const r = indexedDB.open(name); r.onsuccess = () => { const q = r.result.transaction(store).objectStore(store).get(key); q.onsuccess = () => { r.result.close(); resolve(q.result); }; }; }), [name, store, key]);
    const row = (await read("podcast-br-video-features", "features", "episodes"))["old-1"];
    assert.deepEqual([row.number, row.selected, row.handoff, row.youtubeId], ["8", true, "published", "abcdefghijk"]);
    await nav(page, "設定");
    await page.getByText("以前の投稿・配信・分析の記録").waitFor();
    assert.equal((await read("podcast-br-publisher", "studio", "state")).deliveries.length, 1);

    // 切り戻し。新しい版で作った回も、元の版で読める
    await swap(previous);
    assert.ok(await page.locator("nav.tabs button").count() > 4);
    await nav(page, "履歴");
    await page.locator(".history-main").filter({ hasText: "録音は準備で決まる" }).click();
    await page.getByText(/収録機材についての回です/).last().waitFor();
    assert.deepEqual(errors, []);
    console.log("OK: 公開版 → 新版 → 公開版。履歴・設定・途中の回・旧記録が残る");
  } finally { server.close(); }
});
