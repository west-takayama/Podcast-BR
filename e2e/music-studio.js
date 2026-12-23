const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const origin = process.env.MUSIC_ORIGIN || "http://127.0.0.1:4396";
(async () => {
  const browser = await chromium.launch(require("./browser-options"));
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ["clipboard-read", "clipboard-write"] });
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem("podcast-br-settings", JSON.stringify({ apiKey: "mock-music-key", model: "gemini-3-flash" })));
    let requests = 0;
    let sentBytes = 0;
    let lastPrompt = "";
    let receivedBytes = 0;
    let failApi = false;
    let longForm;
    let release;
    let intercept;
    let sent;
    await page.route("**/generativelanguage.googleapis.com/**", async route => {
      const request = route.request();
      assert.equal(request.method(), "POST");
      assert.match(request.url(), /:generateContent$/);
      assert.equal(request.headers()["x-goog-api-key"], "mock-music-key");
      const payload = request.postDataJSON();
      assert.deepEqual(payload.contents[0].parts.map(x => Object.keys(x)), [["text"]]);
      if (longForm) {
        const config = payload.generationConfig;
        assert.equal(config.responseMimeType, "application/json");
        assert.equal(config.responseJsonSchema.properties.evidenceIds.items.maximum, 311);
        assert.equal(config.responseJsonSchema.properties.evidenceIds.items.minimum, 1);
        assert.equal(config.responseJsonSchema.properties.titles.minItems, 3);
        const rows = JSON.parse(payload.contents[0].parts[0].text.split("\n会話 ")[1]);
        assert.deepEqual(rows.map(row => row.id), Array.from({ length: 311 }, (_, i) => i + 1));
        assert.match(rows[310].text, /合成発言621/);
      } else assert.match(payload.contents[0].parts[0].text, /種を分けた/);
      lastPrompt = payload.contents[0].parts[0].text;
      requests++;
      sentBytes = request.postDataBuffer().length;
      if (intercept) { sent(); await intercept; }
      if (failApi) return route.fulfill({ status: 503, json: { error: { message: "fixture" } } });
      const result = {
        titles: ["種を分けよう", "町の庭", "芽が出る頃"], concept: "種から始まる小さな対話",
        stylePrompt: "Warm acoustic folk, intimate vocals",
        keywords: "種、庭、対話", theme: "分け合う", lyricsInstructions: "種を分け合う場面から書く",
        lyrics: requests === 3 ? "二つ目の楽曲案" : "小さな種を　きみに渡す", background: "庭の話から着想", rightsReview: "固有名詞を確認",
        evidenceIds: longForm === "out-of-range" ? [312] : longForm ? ["001", "311", 311] : [2],
        evidence: [{ time: "99:99", text: "偽の引用" }],
      };
      if (longForm === "missing-field") delete result.lyrics;
      const answer = longForm === "bad-json" ? '{"titles":[' : JSON.stringify(result);
      const body = JSON.stringify({ candidates: [{
        content: { parts: [{ text: longForm ? "```json\n" + answer + "\n```" : answer }] },
        finishReason: longForm === "truncated" ? "MAX_TOKENS" : "STOP",
      }], usageMetadata: { promptTokenCount: 123, candidatesTokenCount: 78 } });
      receivedBytes = Buffer.byteLength(body);
      await route.fulfill({ contentType: "application/json", body }).catch(() => {});
    });
    await page.goto(origin);
    await page.evaluate(async () => {
      const { saveEpisode } = await import("/src/lib/history.ts");
      const base = { createdAt: Date.now(), durationSec: 40, removedSec: 0, fileName: "fixture.wav",
        meta: { titles: ["原音は履歴に不要"], description: "", chapters: [], hashtags: [], showNotes: "", keywords: [], transcriptSummary: "" } };
      await saveEpisode({ ...base, id: "00000000-0000-4000-8000-000000000001", chosenTitle: "庭の回",
        transcript: [{ time: "00:05", speaker: "A", text: "町の庭を作ろう" }, { time: "00:19", speaker: "B", text: "近所の人と種を分けた" }] });
      await saveEpisode({ ...base, id: "old-no-transcript", chosenTitle: "古い回" });
      await saveEpisode({ ...base, id: "old-music-draft", chosenTitle: "旧形式の回", music: {
        revision: "legacy-music", settings: { genre: "フォーク", direction: "", theme: "" },
        draft: { titles: ["旧案", "旧案2", "旧案3"], lyrics: "旧形式の歌詞", evidence: [], evidenceNote: "",
          concept: "", stylePrompt: "", keywords: "", theme: "", lyricsInstructions: "", background: "", rightsReview: "" },
      } });
    });
    const section = page.locator(".music-studio");
    const open = async title => {
      await page.getByRole("button", { name: "履歴", exact: true }).click();
      // 履歴は、離れて戻っても開いていた回を保つ
      const row = page.locator(".history-title").getByText(title, { exact: true });
      if (!await section.isVisible()) await row.click();
      await section.locator("summary").first().click();
    };
    await open("古い回");
    await section.getByText(/全文文字起こしが未取得/).waitFor();
    assert.ok(await section.getByRole("button", { name: "楽曲案を生成", exact: true }).isDisabled());
    await page.locator(".history-title").getByText("古い回", { exact: true }).click();
    await open("旧形式の回");
    await section.getByText("旧形式の歌詞", { exact: true }).waitFor();
    assert.ok(await section.getByRole("checkbox", { name: "フォーク", exact: true }).isChecked());
    await page.locator(".history-title").getByText("旧形式の回", { exact: true }).click();
    await open("庭の回");
    const generate = section.getByRole("button", { name: "楽曲案を生成", exact: true });
    assert.equal(await section.getByLabel("ジャンル（自由入力）").inputValue(), "");
    assert.equal(await section.getByLabel("曲調", { exact: true }).inputValue(), "");
    assert.equal(await section.getByLabel("雰囲気", { exact: true }).inputValue(), "");
    assert.equal(requests, 0);
    await section.getByLabel("テーマ（任意）").fill("人とのつながり");
    failApi = true;
    await generate.click();
    await section.getByRole("alert").waitFor();
    assert.equal(requests, 1, "Gemini failure must not trigger extra calls");
    assert.match(lastPrompt, /"genres":\["AIにお任せ"\]/);
    failApi = false;
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(value, ...rest) {
        if (value?.musicVersions) {
          IDBObjectStore.prototype.put = put;
          this.transaction.abort();
          return;
        }
        return put.call(this, value, ...rest);
      };
    });
    await generate.evaluate(button => { button.click(); button.click(); });
    await section.getByText(/保存できませんでした/).waitFor();
    assert.equal(requests, 2);
    assert.match(await section.innerText(), /\[00:19\] 近所の人と種を分けた/);
    assert.doesNotMatch(await section.innerText(), /99:99|偽の引用/);
    await section.getByRole("button", { name: "楽曲案を履歴に保存" }).click();
    await section.getByText("制作履歴に保存しました。").waitFor();
    assert.equal(requests, 2, "retrying storage must not call Gemini");
    for (const [label, text] of [
      ["楽曲タイトル案 1", "種を分けよう"], ["Suno向け英語 Style Prompt", "Warm acoustic folk, intimate vocals"],
      ["歌詞生成指示文（Sunoで歌詞を生成する場合）", "種を分け合う場面から書く"], ["完成歌詞（日本語）", "小さな種を　きみに渡す"],
    ]) {
      await section.getByRole("button", { name: label + "をコピー", exact: true }).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
    }
    await section.getByRole("button", { name: "完成歌詞（日本語）を編集" }).click();
    await section.getByLabel("完成歌詞（日本語）").fill("編集した日本語歌詞");
    await section.getByRole("button", { name: "楽曲案を履歴に保存" }).click();
    await section.getByText("制作履歴に保存しました。").waitFor();
    await page.reload();
    await open("庭の回");
    await section.getByText("編集した日本語歌詞").waitFor();
    assert.equal(await section.getByLabel("テーマ（任意）").inputValue(), "人とのつながり");
    assert.equal(await section.getByRole("link", { name: "Sunoを開く" }).getAttribute("href"), "https://suno.com/create");
    assert.equal(requests, 2);

    await section.getByRole("checkbox", { name: "ロック", exact: true }).check();
    await section.getByRole("checkbox", { name: "ジャズ", exact: true }).check();
    await section.getByLabel("ジャンル（自由入力）").fill("ボサノバ");
    await section.getByLabel("曲調", { exact: true }).selectOption("穏やかで余韻が残る");
    await section.getByLabel("曲調（自由入力）").fill("転調は控えめ");
    await section.getByLabel("雰囲気", { exact: true }).selectOption("温かい");
    await section.getByLabel("雰囲気（自由入力）").fill("夕暮れ");
    await section.getByLabel("自由要望（任意）").fill("96 BPM。ピアノ。囁く歌唱。短い間奏。");
    assert.equal(requests, 2, "editing settings must not call Gemini");
    await section.getByRole("button", { name: "新しい楽曲案を生成" }).click();
    await section.getByText("制作履歴に保存しました。").waitFor();
    for (const text of ["ロック", "ジャズ", "ボサノバ", "転調は控えめ", "温かい", "夕暮れ", "96 BPM"]) assert.ok(lastPrompt.includes(text));
    assert.equal(requests, 3);
    await page.reload();
    await open("庭の回");
    await section.getByText("二つ目の楽曲案", { exact: true }).waitFor();
    const plans = section.getByLabel(/保存済み楽曲案/);
    assert.equal(await plans.locator("option").count(), 2);
    await plans.selectOption({ index: 0 });
    await section.getByText("編集した日本語歌詞", { exact: true }).waitFor();
    await plans.selectOption({ index: 1 });
    await section.getByText("二つ目の楽曲案", { exact: true }).waitFor();
    assert.equal(requests, 3);

    intercept = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { sent = resolve; });
    await section.getByRole("button", { name: "新しい楽曲案を生成" }).click();
    await started;
    await page.getByRole("button", { name: "作成", exact: true }).click();
    release();
    await open("庭の回");
    await section.getByText("二つ目の楽曲案", { exact: true }).waitFor();
    assert.equal(requests, 4);
    assert.equal(await section.getByLabel(/保存済み楽曲案/).locator("option").count(), 2);
    const shortRequestBytes = sentBytes;
    intercept = undefined;
    await page.evaluate(async () => {
      const { getEpisode, saveEpisode } = await import("/src/lib/history.ts");
      const row = await getEpisode("00000000-0000-4000-8000-000000000001");
      await saveEpisode({ ...row, id: "long-synthetic", chosenTitle: "622件の合成回",
        durationSec: 2440, musicVersions: undefined,
        transcript: Array.from({ length: 622 }, (_, i) => ({
          time: String(i * 3), speaker: "", text: `合成発言${i + 1}。` + "長文試験用".repeat(4),
        })),
      });
    });
    await page.reload();
    await open("622件の合成回");
    await section.getByText(/保存済みの発言テキスト311\/622件/).waitFor();
    for (const [mode, errorCode, count] of [["out-of-range", "MUSIC_REFERENCE_RANGE", 5], ["truncated", "MUSIC_TRUNCATED", 6],
      ["bad-json", "MUSIC_JSON", 7], ["missing-field", "MUSIC_FIELD", 8]]) {
      longForm = mode;
      await generate.click();
      await section.getByRole("alert").filter({ hasText: errorCode }).waitFor();
      assert.equal(requests, count);
      assert.equal(await section.getByLabel(/保存済み楽曲案/).count(), 0);
    }
    longForm = "valid";
    await generate.click();
    await section.getByText("制作履歴に保存しました。").waitFor();
    assert.equal(requests, 9);
    await section.getByText(/合成発言621/).first().waitFor();
    assert.equal(await section.getByText("偽の引用", { exact: true }).count(), 0);
    console.log(JSON.stringify({ result: "PASS", requests, shortRequestBytes, longRequestBytes: sentBytes, mockedResponseBytes: receivedBytes }));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
