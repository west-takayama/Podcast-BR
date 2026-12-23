const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { chromium } = require("playwright");

const origin = process.env.CONNECT_ORIGIN || "http://127.0.0.1:4371";
const directed = process.env.CONNECT_DIRECTION === "1";
const v3 = directed || process.env.CONNECT_V3 === "1";
const sourceId = "fixture-audio-file";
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
    assert.equal((await fetch(origin + "/scripts/connect-drive/runner.ts")).status, 200);
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(({ folder, sourceId }) => {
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
        setTitle(title) { this.id = title.includes("JSON") ? (window.fixturePickerInstruction || "instruction") : title.includes("Drive音源") ? sourceId : folder; return this; }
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
    }, { folder, sourceId });

    let instruction;
    let folderGranted = false;
    let reserve = 0;
    let ambiguous = true;
    let firstId;
    let downloads = 0;
    let expire = false;
    let sourceDenied = v3;
    let readReport = 0;
    let geminiRequests = 0;
    let fullSourceUploads = 0;
    let sourceBytes = readFileSync(path);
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
      if (url.pathname === "/drive/v3/files") {
        const q = url.searchParams.get("q") ?? "";
        if (q.includes("connect-instruction-")) return reply(200, { files: [{ id: "instruction", name: "connect-instruction-fixture.json" },
          { id: "fixture-report", name: "connect-instruction-fixture-result.json" }] });
        return reply(200, { files: q.includes(folder) ? [...files.values()].map(item => item.meta) : [] });
      }
      if (url.pathname === "/drive/v3/files/fixture-report") {
        if (url.searchParams.has("alt")) readReport++;
        return reply(200, { id: "fixture-report", name: "connect-instruction-fixture-result.json", parents: [folder],
          mimeType: "application/json", size: "150" });
      }
      if (url.pathname === "/drive/v3/files/" + sourceId) {
        if (sourceDenied) return reply(404, {});
        if (url.searchParams.has("alt")) {
          downloads++;
          return route.fulfill({ status: 200, body: sourceBytes, headers: { ...cors, "content-type": "audio/wav" } });
        }
        return reply(200, { id: sourceId, parents: [folder], name: "fixture.wav", mimeType: v3 ? "application/octet-stream" : "audio/wav", size: String(sourceBytes.length) });
      }
      if (url.pathname === "/drive/v3/files/instruction") {
        if (expire) { expire = false; return reply(401, {}); }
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
        if (ambiguous && meta.mimeType === "video/mp4") { ambiguous = false; firstId = id; return reply(503, {}); }
        return reply(200, {});
      }
      const id = url.pathname.split("/").at(-1);
      const file = files.get(id);
      if (file && url.searchParams.has("alt")) return route.fulfill({ status: 200, body: file.bytes, headers: { ...cors, "content-type": file.meta.mimeType } });
      return file ? reply(200, file.meta) : reply(404, {});
    });

    await page.route("**/generativelanguage.googleapis.com/**", route => {
      const req = route.request();
      geminiRequests++;
      if (req.url().includes("/upload/")) {
        if (req.headers()["content-type"] === "audio/mpeg") fullSourceUploads++;
        return route.fulfill({ json: { file: { name: "files/mock", uri: "https://example.invalid/audio", state: "ACTIVE" } } });
      }
      if (req.url().includes(":generateContent")) {
        const prompt = req.postDataJSON().contents[0].parts.at(-1).text;
        assert.ok(!prompt.includes("Spotify掲載用"));
        if (prompt.includes("指定のキーだけ")) {
          const fields = JSON.parse(prompt.split("指定: ")[1].split("\n")[0]);
          generations.push("copy:" + Object.keys(fields).join(","));
          return route.fulfill({ json: { ...answer(Object.fromEntries(Object.keys(fields).map(key => [key, "模擬 " + key]))),
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } } });
        }
        const captions = prompt.includes("segments");
        if (directed && !captions) {
          assert.match(prompt, /SNS投稿文・ハッシュタグは生成しない/);
          if (instruction.shortTheme) assert.ok(prompt.includes(instruction.shortTheme));
        }
        generations.push(captions ? "caption" : "clips");
        return route.fulfill({ json: { ...answer(captions
          ? { segments: [{ startMs: 0, endMs: 900, speaker: "A", text: "合成での字幕", emphasis: [], needsReview: false }] }
          : { clips: [{ start: 0, end: 5, hook: "模擬候補", why: "模擬" }] }),
          usageMetadata: { promptTokenCount: 100, ...(captions ? {} : { candidatesTokenCount: 20 }) },
        } });
      }
      unexpected.push(req.url());
      return route.abort();
    });

    await page.goto(origin + "/scripts/connect-drive/", { waitUntil: "networkidle" });
    await page.evaluate(() => import("/e2e/fixture-aac.ts"));
    const executorId = await page.locator("#executor").innerText();
    instruction = { format: v3 ? "bridge-connect-v3" : "bridge-connect-v2", ...(v3 ? { sourceDriveId: sourceId } : {}), jobId: "mock-roundtrip", executorId, episodeId: "published-new",
      title: "既存タイトル", description: "既存の概要欄を使用", number: "18", sourceSha256: hash(readFileSync(path)),
      shorts: 1, feature: true, captions: true, productionApproved: true };
    if (directed) {
      sourceDenied = false;
      ambiguous = false;
      const base = { ...instruction, format: "bridge-connect-v4" };
      const validation = await page.evaluate(async base => {
        const { parseInstruction } = await import("/src/modules/connect/contract.ts");
        return [
          { outputs: {} }, { outputs: { shorts: 4 } }, { outputs: { title: "true" } },
          { outputs: { shorts: 2 }, shortRanges: [{ startMs: 0, endMs: 5000 }, { startMs: 3000, endMs: 7000 }] },
        ].every(options => {
          try { parseInstruction({ ...base, ...options }); return false; } catch { return true; }
        });
      }, base);
      assert.equal(validation, true);
      await page.locator("#connect").click();
      await page.locator("#folder").click();
      const cases = [
        [{}, ["mp3"], ["copy:title,description"], ["title", "description"], 1],
        [{ preset: "enhanced" }, ["short-1", "mp3"], ["clips", "copy:title,description,social", "caption"], ["title", "description", "social"], 1],
        [{ preset: "focus", shortTheme: "合成エピソード" }, ["short-1", "feature", "mp3"], ["clips", "copy:title,description,social", "caption"], ["title", "description", "social"], 1],
        [{ preset: "focus", outputs: { mp3: true } }, ["mp3"], [], [], 0],
        [{ outputs: { title: true } }, [], ["copy:title"], ["title"], 1],
        [{ outputs: { shorts: 1 }, videoProfile: "high", shortRanges: [{ startMs: 250, endMs: 4250 }] }, ["short-1"], ["caption"], [], 0],
      ];
      for (const [i, [options, roles, expected, copy, uploads]] of cases.entries()) {
        instruction = { ...base, ...options, jobId: "direction-" + i };
        const offset = generations.length, requestOffset = geminiRequests, uploadOffset = fullSourceUploads;
        const executeJob = () => page.evaluate(async ({ raw, folder }) => {
          const { parseInstruction } = await import("/src/modules/connect/contract.ts");
          const { runInstruction } = await import("/src/modules/connect/production.ts");
          return runInstruction(parseInstruction(raw), undefined, folder, "fixture-drive", new AbortController().signal, () => {});
        }, { raw: instruction, folder });
        if (i === 0) {
          await page.locator("#instruction").click();
          await page.locator("#summary").filter({ hasText: "ジョブ " + instruction.jobId }).waitFor();
          await page.locator("#execute:enabled").evaluate(button => button.click());
          await page.getByText(/生成・Drive保存が完了/).waitFor({ timeout: 60_000 });
        } else {
          await executeJob();
        }
        const result = JSON.parse([...files.values()].find(item => item.meta.name === `connect-${instruction.jobId}-result.json`).bytes);
        assert.deepEqual(result.outputs.map(output => output.role), roles);
        assert.deepEqual(generations.slice(offset), expected);
        assert.deepEqual(Object.keys(result.generatedCopy), copy);
        assert.equal(result.usage.geminiRequestsRecorded, geminiRequests - requestOffset);
        assert.equal(fullSourceUploads - uploadOffset, uploads, "full-source audio uploaded at most once");
        if (!expected.length) assert.equal(result.usage.estimatedApiYen, 0);
        assert.equal(result.publication, "approval-required");
        if (options.shortTheme) assert.equal(result.shortfall, 2);
        if (options.outputs?.mp3) {
          const existing = reserve;
          await executeJob();
          assert.equal(reserve, existing);
          assert.equal(geminiRequests, requestOffset);
        }
        if (options.shortRanges) {
          const manifest = JSON.parse(files.get(result.outputs[0].publisherManifestId).bytes);
          assert.deepEqual(manifest.range, options.shortRanges[0]);
          const txt = files.get(result.outputs[0].publisherTextId);
          assert.ok(txt && txt.meta.name === manifest.files.text, "v4 short has its post TXT");
          assert.equal(manifest.status, "pending_owner_approval");
        }
        assert.equal(result.videoProfile, options.videoProfile === "high" ? "high" : "standard");
        for (const output of result.outputs) {
          const file = join(root, output.role + (output.role === "mp3" ? ".mp3" : ".mp4"));
          writeFileSync(file, files.get(output.driveFileId).bytes);
          execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
          if (output.role !== "mp3") {
            const { streams } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file]));
            const video = streams.find(stream => stream.codec_type === "video");
            const expected = output.role === "feature" ? [640, 360, "24/1"]
              : options.videoProfile === "high" ? [1080, 1920, "30/1"] : [720, 1280, "30/1"];
            assert.deepEqual([video.width, video.height, video.r_frame_rate], expected);
          }
        }
      }
      console.log("OK CONNECT v4 normal, enhanced, focus, explicit MP3/title/fixed cuts, usage and approvals");
      return;
    }
    if (process.env.CONNECT_DEBUG === "1") {
      page.on("console", message => console.log(message.text()));
      await page.exposeFunction("debugConnectStatus", value => console.log("STATUS", value));
      await page.evaluate(() => new MutationObserver(() => window.debugConnectStatus(document.querySelector("#status").textContent))
        .observe(document.querySelector("#status"), { childList: true }));
    }
    await page.locator("#connect").click();
    await page.locator("#folder").click();
    if (v3) await page.locator("#jobs").selectOption(instruction.jobId);
    else await page.locator("#instruction").click();
    await page.getByText(instruction.description, { exact: false }).waitFor();
    if (!v3) await page.locator("#source").setInputFiles(path);
    const execute = page.locator("#execute");
    if (v3) {
      assert.equal(await page.locator("#jobs option").count(), 2);
      assert.equal(await page.locator("#grant-source").isVisible(), false);
      await page.evaluate(() => { window.fixturePickerInstruction = "fixture-report"; });
      await page.locator("#instruction").click();
      await page.getByText(/32KB以下の指示JSON/).waitFor();
      assert.match(await page.locator("#summary").innerText(), /既存タイトル/);
      assert.equal(readReport, 0);
      await execute.click();
      await page.getByText(/source-access-required/).waitFor();
      assert.match(await page.locator("#summary").innerText(), /既存タイトル/);
      assert.deepEqual(generations, []);
      const failure = [...files.values()].find(item => item.meta.name.includes("-failure-"));
      const detail = JSON.parse(failure.bytes);
      assert.equal(detail.stage, "source-access");
      assert.equal(detail.code, "source-access-required");
      assert.equal(detail.usage.geminiRequestsRecorded, 0);
      assert.equal(detail.usage.estimatedApiYen, null);
      assert.equal(detail.usage.inputTokens, null);
      assert.ok(Number.isFinite(detail.elapsedMs));
      assert.ok(Number.isFinite(detail.stageElapsedMs));
      await page.locator("#grant-source").click();
      sourceDenied = false;
      const original = sourceBytes;
      sourceBytes = Buffer.from(original);
      sourceBytes[sourceBytes.length - 1] ^= 1;
      await execute.click();
      await page.getByText(/source-hash-mismatch/).waitFor();
      assert.match(await page.locator("#summary").innerText(), /既存タイトル/);
      assert.deepEqual(generations, []);
      assert.ok([...files.values()].filter(item => item.meta.name.includes("-failure-")).map(item => JSON.parse(item.bytes))
        .some(report => report.stage === "source-hash" && report.code === "source-hash-mismatch"));
      sourceBytes = original;
    }
    await execute.click();
    await page.getByText(/HTTP 503/).waitFor({ timeout: 60_000 });
    assert.deepEqual(generations, ["clips", "caption"]);
    if (v3) {
      expire = true;
      await execute.click();
      await page.getByText(/Google認証の有効期限/).waitFor();
      assert.ok(await execute.isDisabled());
    }
    await page.reload({ waitUntil: "networkidle" });
    await page.evaluate(() => import("/e2e/fixture-aac.ts"));
    assert.equal(await page.locator("#executor").innerText(), executorId);
    await page.locator("#connect").click();
    if (v3) await page.locator("#jobs").selectOption(instruction.jobId);
    else await page.locator("#instruction").click();
    if (!v3) await page.locator("#source").setInputFiles(path);
    await execute.click();
    await page.getByText(/生成・Drive保存が完了/).waitFor({ timeout: 60_000 });
    const receipt = JSON.parse([...files.values()].find(item => item.meta.name.endsWith("-result.json")).bytes);
    assert.equal(receipt.publication, "approval-required");
    assert.equal(receipt.generation, "complete");
    assert.equal(receipt.storage, "complete");
    assert.equal(receipt.title, instruction.title);
    assert.equal(receipt.description, instruction.description);
    assert.ok(geminiRequests > 0);
    assert.equal(receipt.usage.geminiRequestsRecorded, geminiRequests);
    assert.equal(receipt.usage.inputTokens, 200);
    assert.equal(receipt.usage.outputTokens, null);
    assert.equal(receipt.usage.estimatedApiYen, null);
    assert.deepEqual(receipt.outputs.map(item => item.role), ["short-1", "feature"]);
    assert.equal(receipt.outputs[0].driveFileId, firstId);
    assert.deepEqual(generations, ["clips", "caption"]);
    for (const item of receipt.outputs) {
      const file = join(root, item.role + ".mp4");
      writeFileSync(file, files.get(item.driveFileId).bytes);
      execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
      if (v3) {
        const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", file]));
        const video = probe.streams.find(stream => stream.codec_type === "video");
        const audio = probe.streams.find(stream => stream.codec_type === "audio");
        assert.equal(video.codec_name, "h264");
        assert.equal(audio.codec_name, "aac");
        assert.deepEqual([video.width, video.height], item.role === "feature" ? [640, 360] : [720, 1280]);
        if (item.role === "feature") assert.equal(video.r_frame_rate, "24/1");
      }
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
    if (v3) {
      assert.equal(downloads, 2, "hash mismatch is downloaded again, but the accepted audio is reused after the ambiguous save");
      assert.ok(receipt.outputs[0].publisherManifestId);
      // A05-SHORT-R2: the short carries a post TXT linked to the same version; CONNECT never approves.
      const connectManifest = JSON.parse(files.get(receipt.outputs[0].publisherManifestId).bytes);
      const connectText = files.get(receipt.outputs[0].publisherTextId);
      assert.ok(connectText, "CONNECT saved the post TXT");
      assert.equal(connectText.meta.mimeType, "text/plain");
      assert.equal(connectText.meta.appProperties.studioRole, "text");
      assert.equal(connectText.meta.appProperties.versionId, connectManifest.versionId);
      assert.match(connectText.meta.name, /^connect-.+-text\.txt$/);
      assert.equal(connectManifest.files.text, connectText.meta.name);
      assert.equal(connectManifest.status, "pending_owner_approval");
      assert.equal(connectManifest.delivery, undefined);
      const body = new TextDecoder("utf-8", { fatal: true }).decode(connectText.bytes);
      assert.ok(body.startsWith("【タイトル】\n" + connectManifest.title + "\n"));
      assert.ok(body.includes("公開承認: 未承認（pending_owner_approval）"));
      assert.equal(connectManifest.videoSpec.container, "video/mp4");
      assert.equal(connectManifest.videoSpec.videoCodec, "avc");
      const candidates = await page.evaluate(async () => {
        const { listCandidates, verifiedVideo } = await import("/src/modules/publisher/drive.ts");
        const signal = new AbortController().signal;
        const { candidates } = await listCandidates("fixture-drive", signal);
        return Promise.all(candidates.map(async item => ({ title: item.title, digest: (await verifiedVideo(item, "fixture-drive", signal)).digest })));
      });
      assert.deepEqual(candidates, [{ title: instruction.title, digest: receipt.outputs[0].sha256 }]);
      const failure = [...files.values()].filter(item => item.meta.name.includes("-failure-")).map(item => JSON.parse(item.bytes))
        .find(item => item.code === "drive-http-503");
      assert.equal(failure.stage, "drive-save");
    }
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
      sourceBytes = wav;
      assert.ok(wav.length > 16 * 1024 * 1024);
      instruction = { ...instruction, jobId: "mock-long", episodeId: "published-long", sourceSha256: hash(wav), shorts: 0, captions: false };
      if (v3) await page.locator("#refresh-jobs").click();
      if (v3) await page.locator("#jobs").selectOption(instruction.jobId);
    else await page.locator("#instruction").click();
      await page.locator("#summary").getByText("mock-long", { exact: false }).waitFor();
      if (!v3) await page.locator("#source").setInputFiles(long);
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
