const { scores, setEpisode, toShorts } = require("./studio");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const port = process.argv[2] || 4218;
// A staging build (both VITE_*_FOLDER_ID set at build and here) must use only its test folders.
const productionFolders = ["14tBUxITSF8mdAx5eAtBqZvGeKbSq-oqu", "1DULFq2icNQ0WPKk9Vq0ju0inH0QhZeCq"];
const staging = !!process.env.VITE_CANDIDATE_FOLDER_ID;
const folder = process.env.VITE_CANDIDATE_FOLDER_ID || productionFolders[0];
const postingFolder = process.env.VITE_POSTING_FOLDER_ID || productionFolders[1];
const productionLeaks = [];
const oauthResponse = `
  window.google = window.google || {};
  window.google.accounts = { oauth2: { initTokenClient(config) {
    window.observedScope = config.scope;
    window.observedGrantedScopes = config.include_granted_scopes;
    return { requestAccessToken() { config.callback({ access_token: "fixture-token", expires_in: 3600 }); } };
  }}};
`;
const pickerResponse = `
  window.google = window.google || {};
  window.gapi = { load(name, options) { options.callback(); } };
  class View {
    setIncludeFolders() { return this; }
    setSelectFolderEnabled() { return this; }
    setMimeTypes() { return this; }
  }
  class Builder {
    addView() { return this; }
    setOAuthToken() { return this; }
    setDeveloperKey() { return this; }
    setAppId() { return this; }
    setOrigin() { return this; }
    setTitle() { return this; }
    setCallback(callback) { this.callback = callback; return this; }
    build() {
      const callback = this.callback;
      return { setVisible(visible) {
        if (visible) window.setTimeout(() => callback({ action: "picked", docs: [{ id: window.testFolder }] }), 0);
      }};
    }
  }
  window.google.picker = { ViewId: { FOLDERS: "folders" }, Action: { PICKED: "picked", CANCEL: "cancel" }, DocsView: View, PickerBuilder: Builder };
`;
const candidates = {
  clips: [
    { start: 0, end: 5, hook: "短編一", scores, socialPost: "投稿の本文一", hashtags: ["#短編一"] },
    { start: 6, end: 11, hook: "短編二", scores, socialPost: "投稿の本文二", hashtags: ["#短編二"] },
  ],
  episodeFacts: ["素材について話しました。"],
};
const answer = data => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }] });

(async () => {
  const browser = await chromium.launch(require("./browser-options"));
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://accounts.google.com/gsi/client", route => route.fulfill({ contentType: "application/javascript", body: oauthResponse }));
    await page.route("https://apis.google.com/js/api.js", route => route.fulfill({ contentType: "application/javascript", body: pickerResponse }));
    let geminiRequests = 0;
    await page.route("**/generativelanguage.googleapis.com/**", route => {
      geminiRequests++;
      const req = route.request();
      if (req.url().includes("/models?")) return route.fulfill({ json: { models: [{ name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] }] } });
      if (req.url().includes("/upload/")) return route.fulfill({ json: { file: { name: "files/mock", uri: "https://mock/audio", state: "ACTIVE" } } });
      if (req.url().includes(":generateContent")) {
        const prompt = req.postDataJSON().contents[0].parts.at(-1).text;
        return route.fulfill({ json: answer(prompt.includes("概要欄を作ってください") ? { titles: ["検証用"], description: "テストです。" } : candidates) });
      }
      return route.abort();
    });
    const files = new Map();
    const sessions = new Map();
    const verifiedIds = [];
    const uploadedRoles = [];
    const uploadedManifests = [];
    const observedSpecs = [];
    let permitFolder = false;
    let permitPosting = false;
    const postingRequests = [];
    let reserve = 0;
    let failFirstManifest = true;
    let failFirstText = true;
    const texts = new Map();
    let manifestConflict = false;
    await page.route("https://www.googleapis.com/**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const cors = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
        "access-control-allow-headers": "authorization,content-type,x-upload-content-type,x-upload-content-length",
        "access-control-expose-headers": "location",
      };
      const send = (status, json, headers = {}) => route.fulfill({ status, json, headers: { ...cors, ...headers } });
      if (method === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      if (staging && productionFolders.some(id => request.url().includes(id) || (request.postData() ?? "").includes(id))) {
        productionLeaks.push(request.url());
      }
      assert.equal(request.headers().authorization, "Bearer fixture-token");
      assert(!url.pathname.includes("/permissions"), "sharing state stays unchanged");
      if (url.pathname === `/drive/v3/files/${postingFolder}`) {
        postingRequests.push(method);
        return send(permitPosting ? 200 : 404, permitPosting
          ? { id: postingFolder, mimeType: "application/vnd.google-apps.folder", capabilities: { canAddChildren: true } } : {});
      }
      if (url.pathname === `/drive/v3/files/${folder}`) {
        return send(permitFolder ? 200 : 404, permitFolder
          ? { id: folder, mimeType: "application/vnd.google-apps.folder", capabilities: { canAddChildren: true } }
          : {});
      }
      if (url.pathname === "/drive/v3/files/generateIds") {
        reserve++;
        return send(200, { ids: [`video-${reserve}`, `manifest-${reserve}`, `text-${reserve}`] });
      }
      if (url.pathname === "/drive/v3/files") {
        const id = url.searchParams.get("q").match(/value='([a-f0-9]+)'/)[1];
        return send(200, { files: [...files.values()].filter(entry => entry.metadata.appProperties.candidateId === id).map(entry => entry.metadata) });
      }
      if (url.pathname.startsWith("/drive/v3/files/")) {
        const id = url.pathname.split("/").at(-1);
        verifiedIds.push(id);
        return send(files.has(id) ? 200 : 404, files.get(id)?.metadata ?? {});
      }
      if (url.pathname === "/upload/drive/v3/files" && method === "POST") {
        const metadata = request.postDataJSON();
        if (metadata.parents?.includes(postingFolder)) postingRequests.push("upload");
        assert.deepEqual(metadata.parents, [folder]);
        assert(!metadata.permissions);
        assert.match(metadata.appProperties.versionId, /^[a-f0-9]{64}$/);
        if (files.has(metadata.id)) { manifestConflict = true; return send(409, {}); }
        const session = String(sessions.size + 1);
        sessions.set(session, { ...metadata, createdTime: new Date(1700000000000 + Number(session) * 1000).toISOString() });
        return send(200, {}, { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${session}` });
      }
      if (url.pathname === "/upload/drive/v3/files" && method === "PUT") {
        const metadata = sessions.get(url.searchParams.get("upload_id"));
        assert(metadata);
        const role = metadata.appProperties.studioRole;
        uploadedRoles.push(role);
        if (role === "text") {
          assert.equal(metadata.mimeType, "text/plain");
          const body = new TextDecoder("utf-8", { fatal: true }).decode(request.postDataBuffer());
          assert(!body.startsWith("\uFEFF"));
          assert.match(body, /^【タイトル】\n短編[一二]\n/);
          assert(body.includes("以下は管理情報です。投稿本文に含めないでください。"));
          assert(body.includes("配信GUID: 未確認"), "unknown GUID is not guessed");
          assert(body.includes("字幕の焼き込み なし"));
          assert(body.includes("A00-DEC-20261213-02"));
          const video = [...files.values()].find(entry => entry.metadata.appProperties.studioRole === "video" &&
            entry.metadata.appProperties.versionId === metadata.appProperties.versionId);
          assert(video, "the TXT follows its own video");
          assert.equal(metadata.name.replace(/\.txt$/, ""), video.metadata.name.replace(/\.(mp4|webm)$/, ""), "same identifier stem");
          if (failFirstText) {
            // Not committed: the TXT must be retried without resending the video.
            failFirstText = false;
            return send(503, {});
          }
          texts.set(metadata.id, body);
          files.set(metadata.id, { metadata });
          return send(200, { id: metadata.id });
        }
        if (role === "manifest") {
          const manifest = request.postDataJSON();
          assert.equal(manifest.candidateId, metadata.appProperties.candidateId);
          assert.equal(manifest.versionId, metadata.appProperties.versionId);
          assert.equal(manifest.schemaVersion, 2);
          assert.equal(manifest.status, "pending_owner_approval");
          assert.deepEqual(manifest.hashtags, [`#${manifest.title}`]);
          assert(files.has(manifest.video.driveFileId));
          const copy = uploadedManifests.length === 2 ? "投稿文を改訂" :
            manifest.title === "短編一" ? "投稿の本文一" : "投稿の本文二";
          assert.equal(manifest.description, copy + "\n\n本編 第42回「合成回の本編」");
          assert.equal(manifest.parent.title, "合成回の本編");
          assert.equal(manifest.parent.number, "42");
          assert.match(manifest.parent.episodeId, /^[0-9a-f-]{36}$/);
          assert.equal(manifest.video.mimeType, files.get(manifest.video.driveFileId).metadata.mimeType);
          const stem = files.get(manifest.video.driveFileId).metadata.name.replace(/\.(mp4|webm)$/, "");
          assert.deepEqual(manifest.files, { video: manifest.video.filename, manifest: stem + ".json", text: stem + ".txt" });
          assert.equal(metadata.name, stem + ".json");
          assert([...files.values()].some(entry => entry.metadata.name === stem + ".txt"), "TXT is stored before the manifest");
          assert.equal(manifest.source.rssGuid, null);
          assert.equal(manifest.source.episodeNumber, "42");
          assert.match(manifest.source.start, /^00:00:\d\d\.\d{3}$/);
          assert.equal(manifest.aiUsage.captionsBurnedIn, false);
          assert.equal(manifest.audience, null);
          assert.equal(manifest.approval.state, "pending_owner_approval");
          assert.equal(manifest.approval.decision, "A00-DEC-20261213-02");
          assert(manifest.videoSpec, "spec read from the exported file");
          // Default export is RETRO STANDARD (SNS): 720 x 1280, 30 fps. Recorded as read from the file.
          assert.equal(manifest.videoSpec.width, 720);
          assert.equal(manifest.videoSpec.height, 1280);
          assert.equal(manifest.videoSpec.frameRate, 30);
          observedSpecs.push(manifest.videoSpec);
          uploadedManifests.push(manifest);
          if (failFirstManifest) {
            // The server committed but the client lost the response. Hide the
            // first manifest from listing temporarily to force a reserved-ID conflict.
            failFirstManifest = false;
            files.set(metadata.id, { metadata, manifest });
            return send(503, {});
          }
        } else {
          assert(["video/mp4", "video/webm"].includes(metadata.mimeType));
          assert(request.postDataBuffer().length > 0);
        }
        files.set(metadata.id, { metadata });
        return send(200, { id: metadata.id });
      }
      return route.abort();
    });

    await page.goto(`http://localhost:${port}/`);
    await page.getByRole("heading", { name: "Google Drive連携" }).waitFor();
    assert.equal(await page.getByRole("heading", { name: /書き出した動画/ }).count(), 0);
    await page.getByLabel("OAuthクライアントID").fill("fixture.apps.googleusercontent.com");
    await page.getByLabel("Google Cloudプロジェクト番号").fill("123456");
    await page.getByLabel("Picker用ブラウザ制限キー").fill("no-real-key");
    await page.getByRole("button", { name: "Google接続設定を保存" }).click();
    await page.getByRole("button", { name: "Googleに接続", exact: true }).click();
    assert.equal(await page.evaluate(() => window.observedScope), "https://www.googleapis.com/auth/drive.file");
    assert.equal(await page.evaluate(() => window.observedGrantedScopes), false);
    const selectFolder = page.getByRole("button", { name: "投稿候補フォルダを選択" });
    await page.evaluate(() => { window.testFolder = "wrong-folder"; });
    await selectFolder.click();
    await page.getByText("指定の「01_投稿候補」フォルダを選択してください。").waitFor();
    assert.equal(files.size, 0);
    permitFolder = true;
    await page.evaluate(id => { window.testFolder = id; }, folder);
    await selectFolder.click();
    await page.getByRole("status").filter({ hasText: "Google Drive：接続済み・保存先確認済み" }).waitFor();
    assert.equal(geminiRequests, 0);
    await page.locator("input[type=password]").fill("AIzaMOCK");
    await page.getByRole("button", { name: "保存して閉じる" }).click();
    await page.locator(".production-picker input").setInputFiles("speechlike.wav");
    await toShorts(page);
    await page.getByRole("checkbox", { name: /字幕を入れる/ }).uncheck();
    await setEpisode(page);
    await page.getByRole("button", { name: "推奨ショート動画をまとめて生成" }).click();
    await page.getByRole("heading", { name: /書き出した動画\(2本\)/ }).waitFor({ timeout: 90000 });
    await page.getByText("Googleドライブへ保存", { exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Google Drive：接続済み・保存先確認済み" }).waitFor();
    assert.equal(await page.getByLabel("OAuthクライアントID").count(), 0);
    const save = page.getByRole("button", { name: "完成動画をまとめて候補として保存" });
    await save.click();
    await page.getByText(/完了 0本、失敗 2本/).waitFor();
    // Clip one: the TXT failed before commit. Clip two: the manifest committed but its response was lost.
    assert.deepEqual(uploadedRoles, ["video", "text", "video", "text", "manifest"]);
    assert.equal(files.size, 4, "two videos, plus clip two's TXT and committed manifest");
    const firstId = uploadedManifests[0].candidateId;
    // Drive listings may lag immediately after completion. The same reserved IDs must be retried.
    let hideOnce = true;
    await page.route("https://www.googleapis.com/drive/v3/files?**", async route => {
      const request = route.request();
      const query = new URL(request.url()).searchParams.get("q");
      if (request.method() !== "GET" || !hideOnce || !query?.includes(firstId)) return route.fallback();
      hideOnce = false;
      const video = [...files.values()].find(entry => entry.metadata.appProperties.candidateId === firstId && entry.metadata.appProperties.studioRole === "video").metadata;
      return route.fulfill({ json: { files: [video] }, headers: { "access-control-allow-origin": "*" } });
    });
    await page.getByRole("button", { name: "失敗分だけ再試行" }).click();
    await page.getByText(/完了 2本、失敗 0本/).waitFor();
    assert(manifestConflict && verifiedIds.includes("manifest-2") && verifiedIds.includes("text-2"));
    assert.equal(reserve, 2, "retry reuses the same reserved IDs");
    assert.deepEqual(uploadedRoles.slice(5), ["text", "manifest"], "retry sends only the missing TXT and manifest, never a video");
    assert.equal(uploadedRoles.filter(role => role === "video").length, 2);
    assert.equal(files.size, 6);
    assert.equal(new Set([...files.values()].map(entry => entry.metadata.name)).size, 6, "no duplicate file names");
    assert.equal(await save.isDisabled(), true);
    const edited = page.locator(".clip-result").filter({ has: page.getByRole("heading", { name: "短編一" }) });
    await edited.getByText("投稿文・ハッシュタグ", { exact: true }).click();
    await edited.getByLabel("投稿文（短編一）").fill("投稿文を改訂");
    await save.click();
    await page.getByText(/完了 1本、失敗 0本/).waitFor();
    assert.equal(files.size, 9, "revised metadata creates one new set and retains old files");
    assert.equal(texts.size, 3);
    const revisedText = [...texts.values()].at(-1);
    assert(revisedText.includes("【本文】\n投稿文を改訂\n\n本編 第42回「合成回の本編」\n"), "TXT follows the edited post");
    console.log("observed export spec:", JSON.stringify(observedSpecs[0]));
    // uploadedManifests[1] is 短編一 (saved on retry); [2] is its revision.
    assert.equal(uploadedManifests[1].title, "短編一");
    assert.equal(uploadedManifests[2].candidateId, uploadedManifests[1].candidateId);
    assert.notEqual(uploadedManifests[2].candidateId, firstId);
    assert.notEqual(uploadedManifests[2].versionId, uploadedManifests[1].versionId);
    const latest = page.getByRole("link", { name: uploadedManifests[2].versionId.slice(0, 12) });
    assert(await latest.isVisible());
    assert.match(await latest.locator("..").innerText(), /保存時の最新版/);
    const beforeDelivery = geminiRequests;
    assert.equal(await save.isDisabled(), true);

    // Posting delivery: approval notice, cancel, ID-checked folder grant, and a WebM export is refused.
    await page.getByText(/CEO決裁により公開承認となります/).first().waitFor();
    const second = page.locator("details li").filter({ has: page.locator("strong", { hasText: "短編二" }) });
    const deliver = second.getByRole("button", { name: "投稿用に納品" });
    page.once("dialog", dialog => { assert.match(dialog.message(), /公開承認/); dialog.dismiss(); });
    await deliver.click();
    assert.deepEqual(postingRequests, [], "cancelled delivery sends nothing");
    page.once("dialog", dialog => dialog.accept());
    await deliver.click();
    await page.getByText("「04_ショート動画」へのアクセスを許可してから納品してください。").waitFor();
    const grant = page.getByRole("button", { name: "「04_ショート動画」へのアクセスを許可" });
    await page.evaluate(() => { window.testFolder = "wrong-folder"; });
    await grant.click();
    await page.getByText("指定の「04_ショート動画」フォルダを選択してください。").waitFor();
    assert(await grant.isVisible(), "a folder with another ID is not accepted");
    permitPosting = true;
    await page.evaluate(id => { window.testFolder = id; }, postingFolder);
    await grant.click();
    await page.getByText("「04_ショート動画」へのアクセスを確認しました。").waitFor();
    page.once("dialog", dialog => dialog.accept());
    await deliver.click();
    const blocked = second.getByRole("alert");
    await blocked.waitFor();
    assert.match(await blocked.innerText(), /投稿用に納品できません。.*video\/webm.*MP4が必要/);
    assert(!postingRequests.includes("upload"), "nothing is written to the posting folder");
    assert.equal(await second.getByRole("button", { name: "候補として保存" }).count(), 0, "candidate save is unaffected");
    assert.equal(geminiRequests, beforeDelivery, "delivery makes no Gemini request");

    const nav = page.locator("nav");
    await nav.getByRole("button", { name: "設定", exact: true }).click();
    await page.getByRole("button", { name: "Googleとの接続を解除" }).click();
    await page.getByRole("status").filter({ hasText: "Google Drive：未接続" }).waitFor();
    await nav.getByRole("button", { name: "ショート", exact: true }).click();
    const beforeShortcut = geminiRequests;
    await page.getByRole("button", { name: "設定でGoogle Drive連携を開く" }).click();
    await page.getByRole("heading", { name: "Google Drive連携" }).waitFor();
    await page.getByRole("button", { name: "Googleに接続", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Google Drive：接続済み・保存先確認済み" }).waitFor();
    assert.equal(geminiRequests, beforeShortcut);
    await page.reload();
    const persisted = await page.evaluate(() => ({
      config: JSON.parse(localStorage.getItem("studio-drive-public-config")),
      tokenStored: [...Object.values(localStorage), ...Object.values(sessionStorage)].some(data => data.includes("fixture-token")),
    }));
    assert.deepEqual(persisted.config, { clientId: "fixture.apps.googleusercontent.com", project: "123456", pickerKey: "no-real-key" });
    assert.equal(persisted.tokenStored, false);
    await page.locator("nav").getByRole("button", { name: "設定", exact: true }).click();
    assert.equal(await page.getByLabel("OAuthクライアントID").inputValue(), persisted.config.clientId);
    assert.equal(await page.getByLabel("Google Cloudプロジェクト番号").inputValue(), persisted.config.project);
    assert.equal(await page.getByLabel("Picker用ブラウザ制限キー").inputValue(), persisted.config.pickerKey);
    await page.getByRole("status").filter({ hasText: "Google Drive：未接続" }).waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(productionLeaks, [], "a staging build never reaches 01 or 04");
    console.log((staging ? "OK (staging folders only): " : "OK: ") + "Drive batch/retry, versioned metadata, saved browser settings, memory-only token");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
