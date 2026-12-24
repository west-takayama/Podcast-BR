// 端末に残った動画の整理。**消してよいものだけが消えるか**を、保存された中身で確かめる。
//
// 画面の表示が正しくても、別の制作や録音まで消していたら取り返しがつかない。
// 見せる → 選ぶ → 確かめる → 消す の各段で、端末の中を読み直して比べる。
const fs = require("node:fs");
const { launch, mockGemini, openStudio, nav } = require("./studio");
const PORT = process.argv[2] || "4319";

/** 制作3件ぶんを、アプリと同じ形で置く。one は履歴あり、two は履歴なし、now は制作中。 */
const seed = () => new Promise((resolve, reject) => {
  const open = indexedDB.open("podcast-br");
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result, work = db.transaction(["episodes", "assets"], "readwrite");
    const put = (id, value) => work.objectStore("assets").put({ id, value });
    const video = (name, size) => ({ blob: new Blob([new Uint8Array(size).fill(name.length)], { type: "video/mp4" }), filename: name + ".mp4",
      title: name, post: "", description: "", hashtags: [], startMs: 0, endMs: 5000 });
    const checkpoint = (id, videos) => put(`production:${id}:checkpoint`, { revision: "rev-" + id,
      analysis: { facts: ["事実 " + id], topics: [], summary: "要約", pauses: [], clips: [], durationSec: 10 },
      shorts: { nudges: {}, captions: { 0: [{ startMs: 0, endMs: 900, text: "字幕 " + id }] }, ranges: [], speakers: [], speakerLinks: {},
        withCaptions: true, resolution: 720, videos } });
    checkpoint("one", { 0: video("一つめ", 2_000_000), 2: video("二つめ", 1_000_000) });
    checkpoint("two", { 0: video("履歴なし", 500_000) });
    checkpoint("now", { 0: video("制作中", 700_000) });
    checkpoint("empty", {});
    put("production:two:original", new File(["録音"], "two.wav", { type: "audio/wav" }));
    put("production:now:original", new File(["録音"], "now.wav", { type: "audio/wav" }));
    put("production:current", { id: "now" });
    work.objectStore("episodes").put({ id: "one", createdAt: 1, fileName: "one.wav", durationSec: 10, removedSec: 0, chosenTitle: "一回目の題名",
      meta: { titles: ["一回目の題名"], description: "", showNotes: "", chapters: [], hashtags: [], transcriptSummary: "", keywords: [] } });
    work.oncomplete = () => { db.close(); resolve(); };
    work.onabort = () => reject(work.error);
  };
});
/** 端末の中身を、動画は大きさだけにして全部読む。 */
const dump = () => new Promise(resolve => {
  const open = indexedDB.open("podcast-br");
  open.onsuccess = () => {
    const db = open.result, work = db.transaction(["episodes", "assets"]), out = {};
    for (const name of ["episodes", "assets"]) work.objectStore(name).getAll().onsuccess = event => { out[name] = event.target.result; };
    work.oncomplete = () => { db.close(); resolve(JSON.stringify(out, (_key, value) => value instanceof Blob ? `blob ${value.size}` : value)); };
  };
});
const startAnother = () => new Promise(resolve => {
  const open = indexedDB.open("podcast-br");
  open.onsuccess = () => {
    const work = open.result.transaction("assets", "readwrite");
    work.objectStore("assets").put({ id: "production:current", value: { id: "two" } });
    work.oncomplete = () => { open.result.close(); resolve(); };
  };
});

(async () => {
  const browser = await launch(), ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const log = await mockGemini(ctx), fails = [];
  const check = (label, ok, detail = "") => { console.log(`  ${ok ? "ok  " : "NG  "} ${label}${ok ? "" : "  " + detail}`); if (!ok) fails.push(label); };
  const { page, errors } = await openStudio(ctx, PORT);
  const box = page.locator("details", { has: page.locator("summary", { hasText: "端末に残っている動画の整理" }) });

  await page.reload();
  await nav(page, "設定");
  await page.waitForTimeout(800);
  check("残っていない端末には出ない", await box.count() === 0);

  await page.evaluate(seed);
  const videosIn = (state, id) => Object.values(JSON.parse(state).assets.find(row => row.id === `production:${id}:checkpoint`).value.shorts.videos).length;
  const before = await page.evaluate(dump);
  await page.reload();
  await nav(page, "設定");
  await box.locator("summary").click();
  const shown = await box.innerText();
  check("対象の本数と大きさを出す", /3本・3\.3 MB/.test(shown), shown.slice(0, 80));
  check("回の題名と動画の名前を出す", ["一回目の題名", "一つめ", "二つめ", "履歴なし"].every(text => shown.includes(text)), shown);
  check("制作中の分は出さない", !shown.includes("制作中（") && await box.getByRole("checkbox").count() === 2, shown);
  const remove = box.getByRole("button", { name: "選んだ動画を端末から消す" });
  check("何も選ばないと押せない", await remove.isDisabled());
  const small = await box.locator("button, label").evaluateAll(all => all.map(el => el.getBoundingClientRect().height).filter(height => height < 44));
  check("押す所は44px以上", !small.length, String(small));
  if (process.env.SHOT) await box.screenshot({ path: process.env.SHOT });

  const [download] = await Promise.all([page.waitForEvent("download"), box.getByRole("button", { name: /一つめ/ }).click()]);
  const bytes = fs.readFileSync(await download.path());
  check("消す前に、元のまま保存できる", bytes.length === 2_000_000 && bytes.every(byte => byte === 3), String(bytes.length));

  await box.getByRole("checkbox", { name: /一回目の題名/ }).check();
  await remove.click();
  check("消す前に確認が出る", await box.getByRole("alertdialog").innerText().then(text => /2本・2\.9 MB/.test(text) && text.includes("元に戻せません")));
  await box.getByRole("button", { name: "やめる" }).click();
  check("やめると何も変わらない", await page.evaluate(dump) === before);

  await remove.click();
  await box.getByRole("button", { name: "消す", exact: true }).click();
  await box.getByRole("status").waitFor();
  const after = await page.evaluate(dump);
  // 消えた動画を戻したものが、消す前と完全に同じなら、ほかには何も触れていない
  const restored = JSON.parse(after), row = restored.assets.find(({ id }) => id === "production:one:checkpoint");
  check("選んだ制作の動画が消える", videosIn(after, "one") === 0);
  row.value.shorts.videos = JSON.parse(before).assets.find(({ id }) => id === "production:one:checkpoint").value.shorts.videos;
  check("動画のほかは、1文字も変わらない", JSON.stringify(restored) === before);
  check("消した量を知らせる", /2本・2\.9 MB/.test(await box.getByRole("status").innerText()));

  // 一覧を見ている間に、別のタブでその制作を始めた
  await page.evaluate(startAnother);
  await box.getByRole("checkbox", { name: /履歴なし|two|履歴に無い制作/ }).check();
  await remove.click();
  await box.getByRole("button", { name: "消す", exact: true }).click();
  await page.waitForFunction(() => /消していません/.test(document.body.innerText));
  check("見ている間に制作中になった分は消さない", videosIn(await page.evaluate(dump), "two") === 1);

  check("通信をしない", log.count() === 0, String(log.count()));
  check("画面のエラーがない", !errors.length, errors.join(" / "));
  await browser.close();
  console.log(fails.length ? `NG: ${fails.join("、")}` : "OK: 端末に残った動画の整理。選んだ動画だけが消え、制作中・録音・文章・履歴は残る");
  process.exit(fails.length ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
