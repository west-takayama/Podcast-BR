const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const base = process.env.FEATURE_DEV_URL || "http://localhost:4292";
const bgmTest = process.env.FEATURE_TEST_BGM === "1";
const timingTest = process.env.FEATURE_TEST_WEBKIT_TIMING === "1";
const inputRate = process.env.FEATURE_TEST_LOW_RATE === "1" ? 24000 : 44100;
function makeFixture() {
  const temporary = mkdtempSync(join(tmpdir(), "feature-video-fixture-"));
  try {
    const name = join(temporary, timingTest ? "edited.wav" : "edited.mp3");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${inputRate}`,
      "-t", "4", name]);
    return readFileSync(name);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
const audio = makeFixture();

(async () => {
  const browser = await chromium.launch(require("./browser-options"));
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true, serviceWorkers: "block" });
    const remote = [], errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      if (route.request().url().startsWith(base)) return route.continue();
      remote.push(route.request().url()); return route.abort();
    });
    await page.goto(base);
    if (process.env.FEATURE_TEST_CODEC === "1") await page.evaluate(async () => import("/e2e/fixture-aac.ts"));
    if (timingTest) await page.evaluate(() => {
      const NativeVideoEncoder = globalThis.VideoEncoder;
      const modes = [];
      globalThis.testVideoEncoderModes = modes;
      globalThis.VideoEncoder = class extends NativeVideoEncoder {
        constructor(init) {
          let latencyMode;
          let emitted = 0;
          super({ ...init, output(chunk, metadata) {
            if (latencyMode === "realtime" && ++emitted === 2) return;
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            init.output(new EncodedVideoChunk({
              type: chunk.type, timestamp: chunk.timestamp - (chunk.timestamp % 3),
              duration: chunk.duration ?? undefined, data,
            }), metadata);
          } });
          this.recordMode = mode => { latencyMode = mode; modes.push(mode); };
        }

        configure(config) {
          this.recordMode(config.latencyMode);
          super.configure(config);
        }
      };
    });
    await page.getByRole("button", { name: "音声", exact: true }).click();
    const name = timingTest ? "edited.wav" : "edited.mp3";
    const mimeType = timingTest ? "audio/wav" : "audio/mpeg";
    await page.getByLabel(/完成した本編/).setInputFiles({ name, mimeType, buffer: audio });
    await page.getByText("本編を取り込みました。").waitFor();
    if (bgmTest) {
      const toggle = page.getByLabel(/本編に微音BGM/);
      assert.equal(await toggle.isChecked(), false);
      const mp3 = page.getByRole("button", { name: "本編MP3を書き出す" });
      await mp3.click();
      await page.getByText("BGMなし", { exact: true }).waitFor();
      await toggle.check();
      await mp3.click();
      await page.getByText("BGMあり", { exact: true }).waitFor();
      assert.equal(await page.getByRole("link", { name: "MP3を保存" }).count(), 2);
    }
    await page.getByRole("button", { name: "YouTube本編", exact: true }).click();
    await page.getByText("動画化は未選抜").waitFor();
    assert.equal(await page.getByRole("button", { name: "YouTube本編を書き出す" }).count(), 0);
    await page.getByRole("button", { name: "この回を動画化に選抜する" }).click();
    await page.getByText("推奨できるショート 0本", { exact: false }).waitFor();
    await page.getByRole("button", { name: "動画化から除外する" }).click();
    await page.getByText("動画化は未選抜").waitFor();
    await page.getByRole("button", { name: "この回を動画化に選抜する" }).click();
    await page.getByLabel("本編タイトル", { exact: true }).fill("合成音声・選抜した回");
    await page.getByLabel("回番号", { exact: true }).fill("42");
    await page.getByLabel(/本編の配信予定/).fill("2026-12-20T18:15");
    const render = page.getByRole("button", { name: "YouTube本編を書き出す" });
    assert.equal(await page.getByLabel(/本編に微音BGM/).isChecked(), bgmTest);
    await page.evaluate(() => Object.defineProperty(navigator.storage, "getDirectory", {
      configurable: true, value() { throw new DOMException("mock quota", "QuotaExceededError"); },
    }));
    await render.click();
    await page.getByText(/端末の空き容量が足りません/).waitFor();
    await page.evaluate(() => Object.defineProperty(navigator.storage, "getDirectory", { configurable: true, value: undefined }));
    await render.click();
    await page.getByText(/動画の保存領域に対応していません/).waitFor();
    await page.getByRole("button", { name: "編集済み音源をそのまま保存" }).waitFor();
    await page.evaluate(() => { delete navigator.storage.getDirectory; });
    await render.click();
    if (process.env.FEATURE_TEST_CODEC !== "1") {
      await page.getByText(/AAC書き出しに対応していません/).waitFor();
      assert.equal(await page.locator("video").count(), 0);
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "編集済み音源をそのまま保存" }).click();
      const backup = await download;
      assert.equal(backup.suggestedFilename(), name);
      assert.deepEqual(require("node:fs").readFileSync(await backup.path()), audio);
      assert.deepEqual(remote, []);
      console.log("OK without native AAC the source remains and no fallback is loaded");
      return;
    }
    const output = page.locator("video");
    const codecError = page.getByText(/H\.264を書き出せません|H\.264の書き出しに失敗/);
    await output.or(codecError).first().waitFor({ timeout: 45_000 });
    if (await codecError.count()) assert.fail(await codecError.first().textContent());
    if (timingTest) {
      assert.deepEqual(await page.evaluate(() => globalThis.testVideoEncoderModes), ["realtime", "quality"]);
    }
    const symbol = page.getByRole("button", { name: "この本編動画を承認" });
    assert.ok(await symbol.isDisabled());
    if (process.env.FEATURE_SCREENSHOT) await page.screenshot({ path: process.env.FEATURE_SCREENSHOT, fullPage: true });
    await page.getByRole("checkbox", { name: /音声・カバー・タイトルと回番号/ }).check();
    await symbol.click();
    await page.getByRole("button", { name: "承認済み本編の引き渡しを記録する" }).click();
    await page.getByRole("link", { name: "承認済み本編を保存" }).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "YouTube本編", exact: true }).click();
    const confirmed = page.getByRole("link", { name: "承認済み本編を保存" });
    await confirmed.waitFor();
    const awaited = page.waitForEvent("download");
    await confirmed.click();
    const video = await awaited;
    assert.equal(video.suggestedFilename(), "BRIDGE-RADIO-42.mp4");
    if (timingTest) {
      const path = await video.path();
      const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", path]));
      const picture = probe.streams.find(stream => stream.codec_type === "video");
      const sound = probe.streams.find(stream => stream.codec_type === "audio");
      assert.deepEqual([picture.codec_name, picture.width, picture.height, picture.r_frame_rate, picture.nb_frames],
        ["h264", 640, 360, "24/1", "96"]);
      assert.equal(sound.codec_name, "aac");
      assert.deepEqual([sound.profile, sound.sample_rate, sound.channels], ["LC", inputRate === 24000 ? "48000" : "44100", 1]);
      assert.ok(Math.abs(Number(picture.duration) - Number(sound.duration)) < 0.05);
      execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", path, "-f", "null", "-"]);
    }
    await page.getByRole("button", { name: "結果不明を記録" }).click();
    await page.getByText(/要照合・ショートの引き渡し保留/).waitFor();
    await page.getByLabel("YouTube動画IDまたは視聴URL").fill("MockVideo01");
    const publish = page.getByRole("button", { name: "公開を確認しショート保留を解除" });
    assert.ok(await publish.isDisabled());
    await page.getByRole("checkbox", { name: /実際に本編が一般公開/ }).check();
    await publish.click();
    await page.getByRole("link", { name: "YouTube本編を確認" }).waitFor();
    await page.getByText("Shortsの関連動画を設定").click();
    await page.getByLabel("設定を確認したShortの動画ID").fill("MockShort01");
    await page.getByRole("button", { name: "関連動画の設定確認を記録" }).click();
    await page.getByText("MockShort01", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    assert.deepEqual(remote, []);
    assert.deepEqual(errors, []);
    console.log("OK selected/unselected, zero shorts, edited-only MP4, approval, resume, unknown, public confirmation, related-video record, mobile, no API");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
