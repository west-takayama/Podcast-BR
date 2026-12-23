const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { chromium } = require("playwright");

const origin = process.env.CONNECT_ORIGIN || "http://127.0.0.1:4394";
const run = (...args) => execFileSync("ffmpeg", ["-v", "error", ...args]);
const dir = mkdtempSync(join(tmpdir(), "short-recording-"));
const fixtures = [join(dir, "recording.wav"), join(dir, "recording.mp4")];
const rate = 48000;
const channels = 2;
const samples = Buffer.alloc(4 * rate * channels * 2);
for (let frame = 0; frame < 4 * rate; frame++) {
  const time = frame / rate;
  if (time >= 1.2 && time < 2.8) continue;
  [440, 733].forEach((frequency, channel) =>
    samples.writeInt16LE(Math.round(9000 * Math.sin(time * 2 * Math.PI * frequency)), frame * 4 + channel * 2));
}
execFileSync("ffmpeg", ["-v", "error", "-f", "s16le", "-ar", String(rate), "-ac", "2", "-i", "pipe:0", fixtures[0]], { input: samples });
run("-f", "lavfi", "-i", "color=blue:s=160x240:r=24:d=4", "-i", fixtures[0], "-c:v", "libx264", "-c:a", "aac", fixtures[1]);

function analyze(file) {
  const pcm = run("-i", file, "-map", "0:a:0", "-ar", String(rate), "-ac", "2", "-f", "s16le", "pipe:1");
  const read = (frame, channel) => pcm.readInt16LE(frame * 4 + channel * 2) / 32768;
  for (const [channel, frequency] of [[0, 440], [1, 733]]) {
    for (const [start, end] of [[0.2, 0.55], [2.6, 2.95]]) {
      let sin = 0, cos = 0, energy = 0;
      for (let i = Math.round(rate * start); i < Math.round(rate * end); i++) {
        const v = read(i, channel);
        const angle = i * 2 * Math.PI * frequency / rate;
        sin += v * Math.sin(angle);
        cos += v * Math.cos(angle);
        energy += v * v;
      }
      assert.ok(2 * (sin * sin + cos * cos) / ((end - start) * rate * energy) > 0.98, "only the recorded tone remains");
    }
    for (let i = rate; i < 2 * rate; i++) assert.ok(Math.abs(read(i, channel)) < 0.001, "recorded silence remains silent");
  }
}

(async () => {
  const browser = await chromium.launch(require("./browser-options"));
  try {
    assert.equal((await fetch(origin + "/e2e/fixture-aac.ts")).status, 200);
    const page = await browser.newPage({ acceptDownloads: true });
    await page.goto(origin + "/scripts/connect-drive/", { waitUntil: "networkidle" });
    await page.evaluate(() => import("/e2e/fixture-aac.ts"));
    await page.evaluate(() => {
      const input = document.createElement("input");
      input.type = "file";
      input.id = "recording";
      document.body.append(input);
    });
    for (const [index, file] of fixtures.entries()) {
      await page.locator("#recording").setInputFiles(file);
      await page.evaluate(async useVideo => {
        const { createCaptionPreview, renderClip } = await import("/src/lib/video/clip.ts");
        const recording = document.getElementById("recording").files[0];
        const preview = await createCaptionPreview(recording, 0.5, 3.5);
        const video = await renderClip({ recording, useVideo, startSec: 0.5, endSec: 3.5,
          hook: "合成素材", showName: "BRIDGE RADIO", accent: "#ffd400", resolution: 720,
          captionCues: [{ atSec: 0.3, endSec: 1.2, text: "字幕", speaker: "A", speakerColor: "#fff" }] });
        window.audioResults = { "preview.wav": preview, "short.mp4": video };
      }, index === 1);
      for (const name of ["preview.wav", "short.mp4"]) {
        const [download] = await Promise.all([page.waitForEvent("download"), page.evaluate(name => {
          const a = document.createElement("a");
          a.href = URL.createObjectURL(window.audioResults[name]);
          a.download = name;
          a.click();
        }, name)]);
        const verified = join(dir, index + "-" + name);
        writeFileSync(verified, readFileSync(await download.path()));
        analyze(verified);
        if (name === "short.mp4") {
          const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", verified]));
          const video = probe.streams.find(stream => stream.codec_type === "video");
          assert.deepEqual([video.width, video.height, video.codec_name], [720, 1280, "h264"]);
          assert.equal(probe.streams.filter(stream => stream.codec_type === "audio").length, 1);
        }
      }
    }
    console.log("Audio and video recordings: preview and MP4 preserve both source tones and silence; one audio track; 720×1280.");
  } finally {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
