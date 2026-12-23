// A05-SHORT-R2: "投稿用に納品" with a deliverable MP4 (H.264/AAC/30fps).
// Needs a Vite dev server, Chrome with H.264 encoding, and the dev-only AAC encoder fixture.
//   CONNECT_E2E=1 npx vite --host 127.0.0.1 --port 4380 --strictPort &
//   (cd e2e && node make-fixtures.js && E2E_CHROMIUM=/usr/bin/google-chrome node posting-delivery.js http://127.0.0.1:4380)
// Google, Drive and Gemini are mocked. Nothing reaches the real 04_ショート動画 folder.
const { scores, setEpisode, toShorts } = require("./studio");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const base = process.argv[2] || "http://127.0.0.1:4380";
const candidateFolder = "14tBUxITSF8mdAx5eAtBqZvGeKbSq-oqu";
const postingFolder = "1DULFq2icNQ0WPKk9Vq0ju0inH0QhZeCq";
const oauth = `window.google = window.google || {}; window.google.accounts = { oauth2: { initTokenClient(config) {
  return { requestAccessToken() { config.callback({ access_token: "fixture-token", expires_in: 3600 }); } }; } } };`;
const picker = `window.google = window.google || {}; window.gapi = { load(name, options) { options.callback(); } };
  class View { setIncludeFolders() { return this; } setSelectFolderEnabled() { return this; } setMimeTypes() { return this; } }
  class Builder { addView() { return this; } setOAuthToken() { return this; } setDeveloperKey() { return this; } setAppId() { return this; }
    setOrigin() { return this; } setTitle() { return this; } setCallback(c) { this.c = c; return this; }
    build() { const c = this.c; return { setVisible(v) { if (v) setTimeout(() => c({ action: "picked", docs: [{ id: window.testFolder }] }), 0); } }; } }
  window.google.picker = { ViewId: { FOLDERS: "folders" }, Action: { PICKED: "picked", CANCEL: "cancel" }, DocsView: View, PickerBuilder: Builder };`;
const candidates = { clips: [
  { start: 0, end: 5, hook: "短編一", scores, socialPost: "投稿の本文一", hashtags: ["#短編一"] },
  { start: 6, end: 11, hook: "短編二", scores, socialPost: "投稿の本文二", hashtags: ["#短編二"] },
], episodeFacts: ["素材について話しました。"] };

(async () => {
  const browser = await chromium.launch(require("./browser-options"));
  try {
    // SCREENSHOT_DIR=... saves phone-width captures of the save panel for review.
    const shots = process.env.SCREENSHOT_DIR;
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: shots ? 2 : 1 });
    const shot = async (name, title) => {
      if (!shots) return;
      const target = title ? page.locator("details li").filter({ has: page.locator("strong", { hasText: title }) }) : page.locator("details.card").filter({ hasText: "Googleドライブへ保存" });
      await target.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${shots}/${name}.png` });
    };
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://accounts.google.com/gsi/client", route => route.fulfill({ contentType: "application/javascript", body: oauth }));
    await page.route("https://apis.google.com/js/api.js", route => route.fulfill({ contentType: "application/javascript", body: picker }));
    let geminiRequests = 0;
    await page.route("**/generativelanguage.googleapis.com/**", route => {
      geminiRequests++;
      const url = route.request().url();
      if (url.includes("/models?")) return route.fulfill({ json: { models: [{ name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] }] } });
      if (url.includes("/upload/")) return route.fulfill({ json: { file: { name: "files/mock", uri: "https://mock/audio", state: "ACTIVE" } } });
      if (url.includes(":generateContent")) {
        const prompt = route.request().postDataJSON().contents[0].parts.at(-1).text;
        const data = prompt.includes("概要欄を作ってください") ? { titles: ["検証用"], description: "テストです。" } : candidates;
        return route.fulfill({ json: { candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }] } });
      }
      return route.abort();
    });

    // Drive mock with two folders. Each file keeps its parents and appProperties.
    const files = new Map();
    const sessions = new Map();
    const writes = []; // [folder, role] in commit order
    const permitted = new Set([candidateFolder]);
    let reserve = 0;
    let failPostingText = true;
    // Posting manifest attempts: first fails before commit (TXT already in Drive), then commits with its response lost.
    const manifestFaults = ["before-commit", "lost-response"];
    const downloads = [];
    await page.route("https://www.googleapis.com/**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
        "access-control-allow-headers": "authorization,content-type,x-upload-content-type,x-upload-content-length", "access-control-expose-headers": "location" };
      const send = (status, json, headers = {}) => route.fulfill({ status, json, headers: { ...cors, ...headers } });
      if (method === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      assert.equal(request.headers().authorization, "Bearer fixture-token");
      assert(!url.pathname.includes("/permissions"), "sharing is never changed");
      for (const folder of [candidateFolder, postingFolder]) {
        if (url.pathname === `/drive/v3/files/${folder}`) return send(permitted.has(folder) ? 200 : 404,
          permitted.has(folder) ? { id: folder, mimeType: "application/vnd.google-apps.folder", capabilities: { canAddChildren: true } } : {});
      }
      if (url.pathname === "/drive/v3/files/generateIds") {
        assert.equal(url.searchParams.get("count"), "3");
        reserve++;
        return send(200, { ids: [`video-${reserve}`, `manifest-${reserve}`, `text-${reserve}`] });
      }
      if (url.pathname === "/drive/v3/files") {
        const q = url.searchParams.get("q");
        const [, parent] = q.match(/'([^']+)' in parents/);
        const [, key, value] = q.match(/key='(\w+)' and value='([^']+)'/);
        return send(200, { files: [...files.values()].map(entry => entry.metadata)
          .filter(meta => meta.parents.includes(parent) && meta.appProperties[key] === value) });
      }
      if (url.pathname.startsWith("/drive/v3/files/")) {
        const id = url.pathname.split("/").at(-1);
        if (url.searchParams.get("alt") === "media") {
          downloads.push(id);
          return files.has(id) ? route.fulfill({ status: 200, body: files.get(id).body, headers: { ...cors, "content-type": "text/plain" } }) : send(404, {});
        }
        return send(files.has(id) ? 200 : 404, files.get(id)?.metadata ?? {});
      }
      if (url.pathname === "/upload/drive/v3/files" && method === "POST") {
        const metadata = request.postDataJSON();
        assert.equal(metadata.parents.length, 1);
        assert(permitted.has(metadata.parents[0]));
        if (files.has(metadata.id)) return send(409, {});
        const session = String(sessions.size + 1);
        sessions.set(session, { ...metadata, createdTime: new Date(1700000000000 + Number(session) * 1000).toISOString() });
        return send(200, {}, { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${session}` });
      }
      if (url.pathname === "/upload/drive/v3/files" && method === "PUT") {
        const metadata = sessions.get(url.searchParams.get("upload_id"));
        const role = metadata.appProperties.studioRole;
        const folder = metadata.parents[0];
        const body = request.postDataBuffer();
        if (folder === postingFolder && role === "text" && failPostingText) { failPostingText = false; return send(503, {}); }
        const fault = folder === postingFolder && role === "manifest" ? manifestFaults.shift() : undefined;
        if (fault === "before-commit") return send(503, {});
        files.set(metadata.id, { metadata, body });
        writes.push([folder, role, metadata.id]);
        if (fault === "lost-response") return send(503, {});
        return send(200, { id: metadata.id });
      }
      return route.abort();
    });

    await page.goto(base + "/");
    await page.evaluate(async () => import("/e2e/fixture-aac.ts"));
    await page.getByRole("heading", { name: "Google Drive連携" }).waitFor();
    await page.getByLabel("OAuthクライアントID").fill("fixture.apps.googleusercontent.com");
    await page.getByLabel("Google Cloudプロジェクト番号").fill("123456");
    await page.getByLabel("Picker用ブラウザ制限キー").fill("no-real-key");
    await page.getByRole("button", { name: "Google接続設定を保存" }).click();
    await page.getByRole("button", { name: "Googleに接続", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "接続済み・保存先確認済み" }).waitFor();
    await page.locator("input[type=password]").fill("AIzaMOCK");
    await page.getByRole("button", { name: "保存して閉じる" }).click();
    await page.locator(".production-picker input").setInputFiles(__dirname + "/speechlike.wav");
    await toShorts(page);
    await page.getByRole("checkbox", { name: /字幕を入れる/ }).uncheck();
    await setEpisode(page);
    await page.getByText("出力形式 MP4（H.264 / AAC）").waitFor();
    await page.getByRole("button", { name: "推奨ショート動画をまとめて生成" }).click();
    await page.getByRole("heading", { name: /書き出した動画\(2本\)/ }).waitFor({ timeout: 120000 });
    await page.getByText("Googleドライブへ保存", { exact: true }).click();
    const beforeDrive = geminiRequests;
    await shot("1-save-panel");
    const row = title => page.locator("details li").filter({ has: page.locator("strong", { hasText: title }) });
    const deliver = async title => {
      page.once("dialog", dialog => dialog.accept());
      await row(title).getByRole("button", { name: /投稿用に納品|納品を再試行/ }).click();
    };

    // 1. Candidate save only touches 01_投稿候補 and stays unapproved.
    await row("短編一").getByRole("button", { name: "候補として保存" }).click();
    await row("短編一").getByText(/候補として保存完了/).waitFor();
    assert.deepEqual(writes.map(([folder, role]) => [folder, role]), [[candidateFolder, "video"], [candidateFolder, "text"], [candidateFolder, "manifest"]]);
    const candidateManifest = JSON.parse(files.get(writes[2][2]).body);
    assert.equal(candidateManifest.status, "pending_owner_approval");
    assert.equal(candidateManifest.delivery, undefined);
    assert.equal(candidateManifest.description, "投稿の本文一\n\n本編 第42回「合成回の本編」");

    // 2. First delivery asks for the folder grant once; the folder is matched by ID.
    await deliver("短編一");
    await page.getByText("「04_ショート動画」へのアクセスを許可してから納品してください。").waitFor();
    await shot("2-grant-needed", "短編一");
    permitted.add(postingFolder);
    await page.evaluate(id => { window.testFolder = id; }, postingFolder);
    await page.getByRole("button", { name: "「04_ショート動画」へのアクセスを許可" }).click();
    await page.getByText("「04_ショート動画」へのアクセスを確認しました。").waitFor();

    // 3. The TXT fails before commit; then the manifest fails with the TXT already in Drive (its hash is read back
    // from Drive); then the manifest commits but its response is lost.
    await deliver("短編一");
    await row("短編一").getByRole("alert").waitFor();
    await deliver("短編一");
    await row("短編一").getByRole("alert").filter({ hasText: /HTTP 503|通信/ }).waitFor();
    await deliver("短編一");
    await row("短編一").getByRole("alert").filter({ hasText: /HTTP 503|通信/ }).waitFor();
    await deliver("短編一");
    // The lost-response manifest was committed, so the listing now shows a complete set: nothing is resent.
    await row("短編一").getByText("納品済み（再送なし）").waitFor();
    await shot("3-delivered", "短編一");
    const posted = writes.filter(([folder]) => folder === postingFolder);
    assert.deepEqual(posted.map(([, role]) => role), ["video", "text", "manifest"], "one video upload; the manifest is last");
    const ids = Object.fromEntries(posted.map(([, role, id]) => [role, id]));
    const manifest = JSON.parse(files.get(ids.manifest).body);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(files.get(ids.text).body);
    const meta = role => files.get(ids[role]).metadata;
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.status, "approved_for_posting");
    assert.equal(manifest.approval.state, "approved");
    assert.equal(manifest.delivery.folderId, postingFolder);
    assert.equal(manifest.delivery.decision, "A00-DEC-20261213-03");
    assert.match(manifest.delivery.deliveredAt, /^\d{4}-\d\d-\d\dT/);
    assert.equal(manifest.delivery.text.driveFileId, ids.text);
    assert.equal(manifest.video.driveFileId, ids.video);
    assert.deepEqual(manifest.rightsReview, { thirdPartyRights: null, aiDisclosure: null, audience: null });
    assert.equal(manifest.candidateId, candidateManifest.candidateId, "same cut as the candidate");
    assert.equal(manifest.versionId, candidateManifest.versionId);
    assert.equal(manifest.videoSha256, candidateManifest.videoSha256);
    for (const role of ["video", "text", "manifest"]) {
      assert.equal(meta(role).appProperties.videoSha256, manifest.videoSha256);
      assert.equal(meta(role).appProperties.deliveryKind, "posting");
      assert.deepEqual(meta(role).parents, [postingFolder]);
    }
    const stem = meta("video").name.replace(/\.mp4$/, "");
    assert.match(stem, /^[0-9a-f]{12}-[0-9a-f]{12}-短編一$/);
    assert.equal(meta("text").name, stem + ".txt");
    assert.equal(meta("manifest").name, stem + ".json");
    assert.equal(meta("video").mimeType, "video/mp4");
    assert.deepEqual([manifest.videoSpec.container, manifest.videoSpec.videoCodec, manifest.videoSpec.audioCodec, manifest.videoSpec.frameRate,
      manifest.videoSpec.width, manifest.videoSpec.height], ["video/mp4", "avc", "aac", 30, 720, 1280]);
    assert(text.includes("公開承認: 承認済み（approved_for_posting）"));
    assert(text.includes("権利確認（公開承認とは別項目）"));
    assert(text.includes("本編 第42回「合成回の本編」"));
    assert(!text.includes("#42"));
    // R5: the JSON holds the SHA-256 of the TXT bytes in Drive, read back after the partial failure.
    const sha = bytes => require("node:crypto").createHash("sha256").update(bytes).digest("hex");
    assert.equal(manifest.delivery.text.sha256, sha(files.get(ids.text).body));
    assert.equal(manifest.videoSha256, sha(files.get(ids.video).body));
    assert(downloads.includes(ids.text), "the retry read the stored TXT to hash it");
    assert.equal(meta("text").appProperties.deliveredAt, manifest.delivery.deliveredAt, "the retry keeps the TXT's delivery time");
    assert(text.includes(manifest.delivery.deliveredAt));
    // A04's check on the real outputs: postable as delivered; an edited TXT, a missing JSON or a wrong ID is not.
    const folderFacts = [...files.values()].filter(f => f.metadata.parents[0] === postingFolder)
      .map(f => ({ id: f.metadata.id, name: f.metadata.name, mimeType: f.metadata.mimeType, parentId: postingFolder }));
    const hashes = Object.fromEntries([...files.values()].map(f => [f.metadata.id, sha(f.body)]));
    const a04 = await page.evaluate(async ({ folderId, folder, manifest, manifestId, hashes, textId, videoId }) => {
      const { reviewFolder } = await import("/src/lib/deliveryCheck.ts");
      const run = (over = {}) => reviewFolder({ folderId, folder, manifests: { [manifestId]: manifest }, hashes, ...over });
      const wrongId = { ...manifest, video: { ...manifest.video, driveFileId: "not-in-folder" } };
      return {
        delivered: run().chosen.map(s => s.manifestId),
        editedText: run({ hashes: { ...hashes, [textId]: "0".repeat(64) } }).rejected.map(r => r.reasons.join()),
        noJson: run({ folder: folder.filter(f => f.id !== manifestId), manifests: {} }),
        wrongId: run({ manifests: { [manifestId]: wrongId } }).rejected.map(r => r.status),
        videoId,
      };
    }, { folderId: postingFolder, folder: folderFacts, manifest, manifestId: ids.manifest, hashes, textId: ids.text, videoId: ids.video });
    assert.deepEqual(a04.delivered, [ids.manifest]);
    assert(a04.editedText[0].includes("TXTの実SHA-256"));
    assert.equal(a04.noJson.chosen.length, 0);
    assert.deepEqual(a04.noJson.inProgress.map(f => f.id).sort(), [ids.text, ids.video].sort());
    assert.equal(a04.noJson.legacy.length, 0, "an incomplete delivery is never legacy material");
    assert.deepEqual(a04.wrongId, ["incomplete"]);

    // 4. Same video, edited caption: a new version of the same cut is refused, nothing written.
    const box = page.locator(".clip-result").filter({ has: page.getByRole("heading", { name: "短編一" }) });
    await box.getByText("投稿文・ハッシュタグ", { exact: true }).click();
    await box.getByLabel("投稿文（短編一）").fill("投稿文を改訂");
    const writesBefore = writes.length;
    await deliver("短編一");
    await row("短編一").getByRole("alert").filter({ hasText: /別の版.*納品済み/ }).waitFor();
    assert.equal(writes.length, writesBefore, "no duplicate delivery");
    await shot("4-duplicate-refused", "短編一");

    // 5. A second short delivers on its own; candidate files stay pending in 01.
    await deliver("短編二");
    await row("短編二").getByText(/納品完了・公開承認済み/).waitFor();
    assert.equal(writes.filter(([folder]) => folder === postingFolder).length, 6);
    assert(writes.filter(([folder]) => folder === candidateFolder).every(([, , id]) =>
      files.get(id).metadata.appProperties.deliveryKind === undefined));
    assert.equal(geminiRequests, beforeDrive, "saving and delivery make no Gemini request");
    assert.deepEqual(errors, []);
    console.log(`OK: posting delivery MP4/TXT/JSON, ID-checked folder, partial and lost-response recovery, duplicate refused, ${JSON.stringify(manifest.videoSpec)}`);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
