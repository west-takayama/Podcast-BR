const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { chromium } = require("playwright");

const origin = process.env.CONNECT_ORIGIN || "http://127.0.0.1:4371";
const folder = "fixture-connect-folder";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const answer = value => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] });

(async () => {
  const root = mkdtempSync(join(tmpdir(), "connect-drive-"));
  const path = join(root, "fixture.wav");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "7", path]);
  const browser = await chromium.launch(require("./browser-options"));
  try {
    assert.equal((await fetch(origin + "/e2e/fixture-aac.ts")).status, 200);
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(({ folder }) => {
      localStorage.setItem("studio-drive-public-config", JSON.stringify({
        clientId: "mock.apps.googleusercontent.com", project: "123", pickerKey: "mock",
      }));
      const key = "podcast-br-settings";
      localStorage.setItem(key, JSON.stringify({ apiKey: "fixture-gemini", model: "gemini-3-flash" }));
      class Picker {
        addView() { return this; }
        setOAuthToken() { return this; }
        setDeveloperKey() { return this; }
        setAppId() { return this; }
        setOrigin() { return this; }
        setTitle(title) { this.id = title.includes("JSON") ? "instruction" : folder; return this; }
        setCallback(callback) { this.callback = callback; return this; }
        build() { return { setVisible: visible => { if (visible) queueMicrotask(() => this.callback({ action: "picked", docs: [{ id: this.id }] })); } }; }
      }
      class View {
        setIncludeFolders() { return this; }
        setSelectFolderEnabled() { return this; }
        setMimeTypes() { return this; }
      }
      window.gapi = {};
      window.google = {
        accounts: { oauth2: { initTokenClient: options => {
          if (!options.scope.endsWith("/drive.file")) throw Error("unexpected scope");
          return { requestAccessToken: () => options.callback({ access_token: "fixture-drive" }) };
        } } },
        picker: { PickerBuilder: Picker, DocsView: View, ViewId: { FOLDERS: "folder", DOCS: "docs" },
          Action: { PICKED: "picked", CANCEL: "cancel" } },
      };
    }, { folder });

    let instruction;
    let folderGranted = false;
    let reserve = 0;
    let ambiguous = true;
    let firstId;
    const files = new Map(), uploads = new Map(), generations = [], unexpected = [];
    const cors = {
      "access-control-allow-origin": origin, "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
      "access-control-allow-headers": "authorization,content-type,x-upload-content-type,x-upload-content-length",
      "access-control-expose-headers": "location",
    };
    await page.route("https://www.googleapis.com/**", async route => {
      const req = route.request(), url = new URL(req.url());
      assert.ok(!url.pathname.includes("/permissions"));
      const reply = (status, json, headers) => route.fulfill({ status, json, headers: { ...cors, ...headers } });
      if (req.method() === "OPTIONS") return reply(204);
      assert.equal(req.headers().authorization, "Bearer fixture-drive");
      if (url.pathname === "/drive/v3/files/" + folder) {
        if (!folderGranted) { folderGranted = true; return reply(404, {}); }
        return reply(200, { id: folder, mimeType: "application/vnd.google-apps.folder", capabilities: { canAddChildren: true } });
      }
      if (url.pathname === "/drive/v3/files/instruction") {
        if (url.searchParams.has("alt")) return reply(200, instruction);
        return reply(200, { id: "instruction", parents: [folder], mimeType: "application/json", size: String(JSON.stringify(instruction).length) });
      }
      if (url.pathname.endsWith("/generateIds")) return reply(200, { ids: ["file-" + ++reserve] });
      if (req.method() === "POST" && url.pathname === "/upload/drive/v3/files") {
        const meta = req.postDataJSON();
        assert.deepEqual(meta.parents, [folder]);
        uploads.set(meta.id, meta);
        return reply(200, {}, { location: "https://www.googleapis.com/upload/drive/v3/files?id=" + meta.id });
      }
      if (req.method() === "PUT" && url.pathname === "/upload/drive/v3/files") {
        const id = url.searchParams.get("id"), meta = uploads.get(id), bytes = req.postDataBuffer();
        assert.equal(meta.appProperties.sha256, hash(bytes));
        assert.ok(!files.has(id), "must not re-upload a verified file");
        files.set(id, { meta: { ...meta, size: String(bytes.length), sha256Checksum: hash(bytes) }, bytes });
        if (ambiguous) { ambiguous = false; firstId = id; return reply(503, {}); }
        return reply(200, {});
      }
      const id = url.pathname.split("/").at(-1);
      const file = files.get(id);
      return file ? reply(200, file.meta) : reply(404, {});
    });

    await page.route("**/generativelanguage.googleapis.com/**", route => {
      const req = route.request();
      if (req.url().includes("/upload/")) return route.fulfill({ json: { file: { name: "files/mock", uri: "https://example.invalid/audio", state: "ACTIVE" } } });
      if (req.url().includes(":generateContent")) {
        const prompt = req.postDataJSON().contents[0].parts.at(-1).text;
        assert.ok(!prompt.includes("Spotify掲載用"));
        const captions = prompt.includes("segments");
        generations.push(captions ? "caption" : "clips");
        return route.fulfill({ json: answer(captions
          ? { segments: [{ startMs: 0, endMs: 900, speaker: "A", text: "合成での字幕", emphasis: [], needsReview: false }] }
          : { clips: [{ start: 0, end: 5, hook: "模擬候補", why: "模擬" }] }) });
      }
      unexpected.push(req.url());
      return route.abort();
    });

    await page.goto(origin + "/scripts/connect-drive/", { waitUntil: "networkidle" });
    await page.evaluate(() => import("/e2e/fixture-aac.ts"));
    const executorId = await page.locator("#executor").innerText();
    instruction = { format: "bridge-connect-v2", jobId: "mock-roundtrip", executorId, episodeId: "published-new",
      title: "既存タイトル", description: "既存の概要欄を使用", number: "18", sourceSha256: hash(readFileSync(path)),
      shorts: 1, feature: true, captions: true, productionApproved: true };
    if (process.env.CONNECT_DEBUG === "1") {
      page.on("console", message => console.log(message.text()));
      await page.exposeFunction("debugConnectStatus", value => console.log("STATUS", value));
      await page.evaluate(() => new MutationObserver(() => window.debugConnectStatus(document.querySelector("#status").textContent))
        .observe(document.querySelector("#status"), { childList: true }));
    }
    await page.locator("#connect").click();
    await page.locator("#folder").click();
    await page.locator("#instruction").click();
    await page.getByText(instruction.description, { exact: false }).waitFor();
    await page.locator("#source").setInputFiles(path);
    const execute = page.locator("#execute");
    await execute.click();
    await page.getByText(/HTTP 503/).waitFor({ timeout: 60_000 });
    assert.deepEqual(generations, ["clips", "caption"]);
    await page.reload({ waitUntil: "networkidle" });
    await page.evaluate(() => import("/e2e/fixture-aac.ts"));
    assert.equal(await page.locator("#executor").innerText(), executorId);
    await page.locator("#connect").click();
    await page.locator("#instruction").click();
    await page.locator("#source").setInputFiles(path);
    await execute.click();
    await page.getByText(/生成・Drive保存が完了/).waitFor({ timeout: 60_000 });
    const receipt = JSON.parse([...files.values()].find(item => item.meta.name.endsWith("-result.json")).bytes);
    assert.equal(receipt.publication, "approval-required");
    assert.equal(receipt.generation, "complete");
    assert.equal(receipt.storage, "complete");
    assert.equal(receipt.title, instruction.title);
    assert.equal(receipt.description, instruction.description);
    assert.deepEqual(receipt.outputs.map(item => item.role), ["short-1", "feature"]);
    assert.equal(receipt.outputs[0].driveFileId, firstId);
    assert.deepEqual(generations, ["clips", "caption"]);
    for (const item of receipt.outputs) {
      const file = join(root, item.role + ".mp4");
      writeFileSync(file, files.get(item.driveFileId).bytes);
      execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
    }
    const otherDeviceRejected = await page.evaluate(async ({ input, folder }) => {
      const { runInstruction } = await import("/src/modules/connect/production.ts");
      const unknown = { ...input, executorId: crypto.randomUUID() };
      try {
        await runInstruction(unknown, document.querySelector("#source").files[0], folder, "fixture-drive", new AbortController().signal, () => {});
        return false;
      } catch (error) { return error.message.includes("この端末に割り当て"); }
    }, { input: instruction, folder });
    assert.ok(otherDeviceRejected);
    const before = reserve;
    await execute.click();
    await page.getByText(/生成・Drive保存が完了/).waitFor();
    assert.equal(reserve, before);
    assert.deepEqual(unexpected, []);
    const locked = await page.evaluate(async () => {
      const { singleExecutor } = await import("/src/modules/connect/journal.ts");
      return navigator.locks.request("bridge-connect-v2:contention", async () => {
        try { await singleExecutor("contention", async () => {}); return false; } catch { return true; }
      });
    });
    assert.ok(locked);
    if (process.env.CONNECT_LONG === "1") {
      const long = join(root, "long.wav");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "125", "-ac", "2", long]);
      const wav = readFileSync(long);
      assert.ok(wav.length > 16 * 1024 * 1024);
      instruction = { ...instruction, jobId: "mock-long", episodeId: "published-long", sourceSha256: hash(wav), shorts: 0, captions: false };
      await page.locator("#instruction").click();
      await page.getByText("mock-long", { exact: false }).waitFor();
      await page.locator("#source").setInputFiles(long);
      await execute.click();
      await page.getByText(/生成・Drive保存が完了/).waitFor({ timeout: 120_000 });
      const output = [...files.values()].find(item => item.meta.name === "connect-mock-long-feature.mp4");
      assert.ok(output);
      const rendered = join(root, "long.mp4");
      writeFileSync(rendered, output.bytes);
      const seconds = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", rendered]));
      assert.ok(Math.abs(seconds - 125) < 0.1);
      assert.deepEqual(generations, ["clips", "caption"]);
      console.log("Long fixture:", wav.length, "bytes input,", seconds, "seconds output; no additional Gemini generation");
    }
    console.log("OAuth/Picker/Drive/Gemini mocked round trip: candidate, subtitle, two decoded files, receipt, ambiguous save recovery and tab lock passed");
  } finally {
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
