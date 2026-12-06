const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const origin = process.env.MUSIC_ORIGIN || "http://127.0.0.1:4396";
const guid = "12345678-1234-1234-1234-123456789abc";
const title = "合成の配信済みエピソード";
const body = `エピソードID: ${guid}
タイトル: ${title}
[00:00:04.000 - 00:00:09.000] 合成発言はじめ
[00:40:37.000 - 00:40:38.000] 合成発言おわり
`;
(async () => {
  const browser = await chromium.launch(require("./browser-options"));
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => {
      localStorage.setItem("podcast-br-settings", JSON.stringify({ apiKey: "mock-music-key", model: "gemini-3-flash" }));
      localStorage.setItem("studio-drive-public-config", JSON.stringify({
        clientId: "fixture.apps.googleusercontent.com", project: "123456", pickerKey: "fixture",
      }));
    });
    await page.route("https://accounts.google.com/gsi/client", route => route.fulfill({
      contentType: "application/javascript", body: `window.google = {accounts:{oauth2:{initTokenClient(config) {
        window.scopeUsed = config.scope;
        return {requestAccessToken(){config.callback({access_token:"fixture",expires_in:3600});}};
      }}}};`,
    }));
    await page.route("https://apis.google.com/js/api.js", route => route.fulfill({
      contentType: "application/javascript", body: `window.gapi = {load(name, options) {
        class View { setIncludeFolders(){return this} setSelectFolderEnabled(){return this} setMimeTypes(){return this} setQuery(){return this} }
        class Builder {
          addView(){return this} setOAuthToken(){return this} setDeveloperKey(){return this} setAppId(){return this}
          setOrigin(){return this} setTitle(){return this} setCallback(callback){this.callback=callback;return this}
          build(){return {setVisible: visible => {if(visible) queueMicrotask(() => this.callback({action:"picked",docs:[{id:"fixture"}]}));}}}
        }
        window.google.picker = {DocsView:View, PickerBuilder:Builder, ViewId:{DOCS:"docs"}, Action:{PICKED:"picked"}};
        options.callback();
      }};`,
    }));
    let feedReads = 0, feedFailure = true;
    const anotherGuid = "12345678-1234-1234-1234-123456789abd";
    const feed = `<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
      <item><guid>${guid}</guid><title>${title}</title><pubDate>Tue, 24 Nov 2026 15:00:00 GMT</pubDate><itunes:duration>00:40:40</itunes:duration></item>
      <item><guid>${anotherGuid}</guid><title>${title}</title><pubDate>Mon, 23 Nov 2026 15:00:00 GMT</pubDate><itunes:duration>2000</itunes:duration></item>
    </channel></rss>`;
    await page.route("https://anchor.fm/s/*/podcast/rss", route => {
      feedReads++;
      return route.fulfill({ status: feedFailure ? 503 : 200, contentType: "application/rss+xml", body: feed });
    });
    let reads = 0, gemini = 0, driveLookups = 0;
    await page.route("https://www.googleapis.com/drive/v3/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      const headers = { "access-control-allow-origin": "*" };
      assert.equal(req.method(), "GET");
      assert.equal(req.headers().authorization, "Bearer fixture");
      if (url.searchParams.has("alt")) {
        reads++;
        return route.fulfill({ headers, contentType: "text/plain", body });
      }
      if (url.searchParams.has("q")) {
        driveLookups++;
        return route.fulfill({ headers, json: { files: [] } });
      }
      if (url.pathname.endsWith("/fixture")) return route.fulfill({ headers, json: {
        id: "fixture", name: `${guid}.txt`, mimeType: "text/plain", size: String(Buffer.byteLength(body)),
      } });
      return route.fulfill({ headers, status: 404 });
    });
    await page.route("https://generativelanguage.googleapis.com/**", route => {
      if (route.request().method() === "GET") return route.fulfill({ json: { models: [] } });
      assert.equal(route.request().method(), "POST");
      gemini++;
      const parts = route.request().postDataJSON().contents[0].parts;
      assert.deepEqual(parts.map(Object.keys), [["text"]]);
      assert.match(parts[0].text, /合成発言おわり/);
      return route.fulfill({ json: { candidates: [{ content: { parts: [{ text: JSON.stringify({
        titles: ["合成案", "合成案2", "合成案3"], concept: "対話", stylePrompt: "Folk", keywords: "対話",
        theme: "音声", lyricsInstructions: "日本語", lyrics: "合成歌詞", background: "発言", rightsReview: "確認", evidenceIds: [2],
      }) }] } }] } });
    });
    await page.goto(origin);
    await page.getByRole("button", { name: "設定", exact: true }).click();
    await page.getByRole("button", { name: "Googleに接続", exact: true }).click();
    await page.getByText("Google Drive：接続済み・保存先の選択が必要", { exact: true }).first().waitFor();
    assert.equal(await page.evaluate(() => window.scopeUsed), "https://www.googleapis.com/auth/drive.file");
    await page.getByRole("button", { name: "履歴", exact: true }).click();
    await page.getByText("配信済み回を文字起こしから登録", { exact: true }).click();
    await page.getByText("配信回を選ぶ", { exact: true }).click();
    await page.getByText(/配信一覧を取得できませんでした/).waitFor();
    await page.getByText("詳細設定", { exact: true }).click();
    await page.getByLabel("GUIDを手入力する").check();
    await page.getByLabel("配信エピソードGUID").fill(guid);
    await page.getByLabel("音源時間（分:秒）").fill("40:40");
    assert.ok(await page.getByRole("button", { name: "保存済み全文を取得" }).isEnabled());
    feedFailure = false;
    await page.getByRole("button", { name: "配信一覧を再読込" }).click();
    await page.getByLabel("タイトル検索").fill("合成");
    await page.getByLabel("配信日（日本時間）").fill("2026-11-25");
    assert.equal(await page.getByRole("button", { name: /2026-11-24.*合成/ }).count(), 0);
    await page.getByRole("button", { name: /2026-11-25.*合成.*40:40/ }).click();
    assert.equal(feedReads, 2);
    await page.getByRole("button", { name: "保存済み全文を取得" }).click();
    await page.getByText(/アクセスできるファイルが見つかりません/).waitFor();
    await page.getByRole("button", { name: "Driveでファイルを選択" }).click();
    const section = page.locator(".music-studio");
    await section.getByText("MUSIC STUDIO", { exact: true }).click();
    await section.getByText(/保存済みの発言テキスト2\/2件/).waitFor();
    assert.equal(reads, 1);
    assert.equal(gemini, 0);
    await page.reload();
    await page.getByRole("button", { name: "履歴", exact: true }).click();
    await page.getByText("配信済み回を文字起こしから登録", { exact: true }).click();
    await page.getByText("配信回を選ぶ", { exact: true }).click();
    await page.getByRole("button", { name: /2026-11-25.*合成.*40:40/ }).click();
    await page.getByRole("button", { name: "保存済み全文を取得" }).click();
    await page.getByText("端末の保存済み全文を使用しました。").waitFor();
    assert.equal(await page.locator(".history-title").getByText(title, { exact: true }).count(), 1);
    await section.getByText("MUSIC STUDIO", { exact: true }).click();
    await section.getByRole("button", { name: "楽曲案を生成", exact: true }).click();
    await section.getByText("制作履歴に保存しました。").waitFor();
    assert.equal(reads, 1);
    assert.equal(gemini, 1);
    assert.equal(driveLookups, 1);
    console.log("Saved transcript registration, local restore and MUSIC STUDIO generation PASS");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
