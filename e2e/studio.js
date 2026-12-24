// 画面ごしの検証で共有する道具。Gemini の身代わりと、画面の開き方。
const path = require("node:path");
const { chromium } = require("playwright");

const scores = { interest: 24, insight: 22, hook: 16, empathy: 13, completeness: 13 };
const answer = data => ({ usageMetadata: { promptTokenCount: 123, candidatesTokenCount: 45, thoughtsTokenCount: 6, cachedContentTokenCount: 0 },
  candidates: [{ content: { parts: [{ text: typeof data === "string" ? data : JSON.stringify(data) }] }, finishReason: "STOP" }] });
const samples = {
  analysis: {
    clips: [
      { start: "00:00", end: "00:05", hook: "最初の候補", scores, why: "理由", socialPost: "ショート用の投稿文", hashtags: ["#対話"] },
      { start: "00:05", end: "00:10", hook: "次の候補", scores, why: "理由" },
    ],
    episodeFacts: ["会話では収録機材について話した。", "たかやまは「録音は準備で決まる」と話した。"],
    topics: [{ time: "00:00", label: "収録機材の話" }, { time: "00:06", label: "準備の大切さ" }],
    summary: "収録機材と準備について話した回。",
  },
  copy: { titles: ["録音は準備で決まる", "いい音って何?", "機材の話"], description: "収録機材についての回です。\n準備の話をしました。", hashtags: ["#ポッドキャスト"], keywords: ["収録", "機材"] },
  captions: { segments: [
    { startMs: 700, endMs: 1200, speaker: "A", text: "収録機材を使います", emphasis: ["機材"], needsReview: false },
    { startMs: 1500, endMs: 1950, speaker: "B", text: "はい", needsReview: false },
    { startMs: 2250, endMs: 2750, speaker: "C", text: "そうですね", needsReview: false },
    { startMs: 3000, endMs: 3600, speaker: "A", text: "説明します", needsReview: false },
  ] },
  transcript: { segments: [{ time: "00:00", speaker: "たかやま", text: "収録機材を使います。" }, { time: "00:05", speaker: "にし", text: "録音は準備で決まる。" }] },
  topics: { patterns: ["傾向"], gaps: ["穴"], ideas: [{ title: "次のお題", why: "理由", angles: ["切り口"], hook: "引き", related: [] }] },
};
/** 依頼文から、何を頼まれたかを見分ける。 */
const kindOf = text => text.includes("概要欄を作ってください") ? "copy" : text.includes("startMs") ? "captions"
  : text.includes("episodeFacts") || text.includes("clips") ? "analysis" : text.includes("ideas") ? "topics" : text.includes("stylePrompt") ? "music" : "transcript";

/** handlers[kind] に値・関数・Response 相当を渡すと、その種類の返事を差し替える。 */
async function mockGemini(ctx, handlers = {}, models = ["gemini-3-flash"]) {
  const log = { uploads: [], generations: [] };
  await ctx.route("**/generativelanguage.googleapis.com/**", async route => {
    const request = route.request(), url = request.url();
    if (url.includes("/models?")) return route.fulfill({ json: { models: models.map(name => ({ name: "models/" + name, supportedGenerationMethods: ["generateContent"] })) } });
    if (url.includes("/upload/")) {
      log.uploads.push({ bytes: request.postDataBuffer(), mime: request.headers()["content-type"] });
      if (handlers.upload) { const custom = await handlers.upload(log.uploads.length); if (custom) return route.fulfill(custom); }
      return route.fulfill({ json: { file: { name: "files/mock", uri: "https://mock/audio", state: "ACTIVE" } } });
    }
    if (!url.includes(":generateContent")) return route.abort();
    const { parts } = request.postDataJSON().contents[0], text = parts.at(-1).text, kind = kindOf(text);
    log.generations.push({ kind, parts, text, model: /models\/([^:]+):/.exec(url)?.[1] });
    const handler = handlers[kind];
    const value = typeof handler === "function" ? await handler({ parts, text, model: log.generations.at(-1).model, count: log.generations.filter(g => g.kind === kind).length }) : handler;
    if (value === "drop") return route.abort("connectionreset").catch(() => {}); // 通信が切れた
    if (value?.status) return route.fulfill({ status: value.status, json: value.json });
    return route.fulfill({ json: value?.candidates ? value : answer(value ?? samples[kind] ?? {}) });
  });
  log.count = () => log.uploads.length + log.generations.length;
  log.of = kind => log.generations.filter(g => g.kind === kind);
  return log;
}

async function launch() { return chromium.launch(require("./browser-options")); }
const nav = (page, name) => page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();

/** APIキーを入れて「作成」を開く。 */
async function openStudio(ctx, port, prepare) {
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", dialog => dialog.accept());
  await page.goto(`http://localhost:${port}/`);
  if (prepare) { await page.evaluate(prepare); await page.reload(); }
  const key = page.locator("input[type=password]");
  if (await key.isVisible().catch(() => false) || !prepare) { await key.fill("AIzaMOCK"); await page.getByRole("button", { name: "保存して閉じる" }).click(); }
  return { page, errors };
}
const speech = path.join(__dirname, "speechlike.wav");
const pick = (page, file = speech) => page.locator(".production-picker input[type=file]").setInputFiles(file);

/** 回番号と本編タイトルを入れる(任意の項目)。「ショート」画面か、履歴の回を開いた状態で呼ぶ。 */
async function setEpisode(page, number = "42", title = "合成回の本編") {
  const field = page.getByRole("textbox", { name: "回番号" });
  if (!await field.isVisible()) await page.getByText(/^本編 第|^本編の回番号/).click();
  await field.fill(number);
  await page.getByRole("textbox", { name: "本編タイトル" }).fill(title);
  await field.locator("xpath=ancestor::form").getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText(`本編 第${number}回「${title}」`, { exact: true }).waitFor();
}
/** 作成 → 分析 → 「ショート」を開く。 */
async function toShorts(page) {
  await page.getByRole("button", { name: "ショートを作る →" }).click();
  await page.getByRole("heading", { name: "✂️ ショートの候補", exact: true }).waitFor();
}
/** 検証の本体を包む。落ちたら終了コードで知らせる。 */
const run = main => (async () => { const browser = await launch(); try { await main(browser, process.argv[2] || 4218); } finally { await browser.close(); } })()
  .catch(error => { console.error(error); process.exitCode = 1; });
const phone = { viewport: { width: 390, height: 844 } };
module.exports = { scores, answer, samples, mockGemini, launch, nav, openStudio, speech, pick, setEpisode, toShorts, run, phone };
