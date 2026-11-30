const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, copyFileSync, readFileSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { chromium } = require("playwright");

const origin = process.env.RETRO_ORIGIN || "http://127.0.0.1:4375";
const rounds = Number(process.env.RETRO_ROUNDS || 3);
const duration = Number(process.env.RETRO_SECONDS || 30);
const bgmTest = process.env.BGM_COMPARE === "1";
const profiles = bgmTest ? [
  { name: "mp3-dry", mp3: true, bgm: false }, { name: "mp3-wet", mp3: true, bgm: true },
  { name: "feature-dry", height: 360, width: 640, fps: 24, snsRetro: true, bgm: false },
  { name: "feature-wet", height: 360, width: 640, fps: 24, snsRetro: true, bgm: true },
] : [
  { name: "short-direct", short: true, resolution: 720, width: 720, height: 1280, fps: 30 },
  { name: "short-retro-sns", short: true, resolution: "sns", width: 720, height: 1280, fps: 30 },
  { name: "feature-previous", height: 360, width: 640, fps: 24 },
  { name: "feature-retro-sns", height: 360, width: 640, fps: 24, snsRetro: true },
];

async function resources(cdp) {
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  return {
    cpu: processInfo.reduce((sum, process) => sum + process.cpuTime, 0),
    rssKiB: processInfo.reduce((sum, { id }) => {
      try { return sum + Number(readFileSync(`/proc/${id}/status`, "utf8").match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0); }
      catch { return sum; }
    }, 0),
  };
}

(async () => {
  const dir = mkdtempSync(join(tmpdir(), "retro-video-"));
  try {
    const fixture = process.env.BGM_FIXTURE || join(dir, "audio.wav");
    if (!process.env.BGM_FIXTURE) execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", bgmTest
      ? "aevalsrc='0.12*(sin(2*PI*147*t)+0.4*sin(2*PI*441*t))*(0.6+0.4*cos(7*t))*max(0.04,min(1,4*sin(2*t)))':s=48000"
      : "sine=f=440:r=48000", "-t", String(duration), fixture]);
    const audioHashes = new Map();
    for (let round = 0; round < rounds; round++) {
      const order = round % 2 ? [...profiles].reverse() : profiles;
      for (const profile of order) {
        const browser = await chromium.launch(require("./browser-options"));
        try {
          const page = await browser.newPage({ acceptDownloads: true, serviceWorkers: "block" });
          const external = [];
          await page.route("**/*", route => {
            if (route.request().url().startsWith(origin + "/")) return route.continue();
            external.push(route.request().url());
            return route.abort();
          });
          await page.goto(origin);
          await page.evaluate(async () => {
            await import("/e2e/fixture-aac.ts");
            await import("/src/lib/video/clip.ts");
            await import("/src/modules/video/longVideo.ts");
            const field = document.createElement("input");
            field.type = "file";
            field.id = "fixture";
            document.body.append(field);
          });
          await page.locator("#fixture").setInputFiles(fixture);
          const cdp = await browser.newBrowserCDPSession();
          const before = await resources(cdp);
          let peak = before.rssKiB;
          const sampler = setInterval(() => {
            void resources(cdp).then(value => { peak = Math.max(peak, value.rssKiB); }).catch(() => {});
          }, 100);
          const timings = await page.evaluate(async ({ profile, duration }) => {
            const file = document.querySelector("#fixture").files[0];
            const { renderClip } = await import("/src/lib/video/clip.ts");
            const { renderEpisodeMp3 } = await import("/src/modules/audio/episodeMp3.ts");
            const { generateLongVideo } = await import("/src/modules/video/longVideo.ts");
            const { getTimings, clearTimings } = await import("/src/lib/timing.ts");
            const logo = profile.short ? await fetch("/icon-192.png").then(r => r.blob()).then(createImageBitmap) : undefined;
            clearTimings();
            const started = performance.now();
            window.output = profile.mp3 ? await renderEpisodeMp3(file, profile.bgm, new AbortController().signal) : profile.short ? await renderClip({ recording: file, startSec: 0, endSec: duration,
              resolution: profile.resolution, logo, hook: "字幕の視認性", showName: "BRIDGE RADIO", accent: "#ffd400",
              captionCues: [{ atSec: 0.5, endSec: 4, text: "同じ素材で字幕を比較します", speaker: "話者A" }],
            }) : (await generateLongVideo({ file, title: "同一素材で書き出し比較", number: "42", height: profile.height,
              snsRetro: profile.snsRetro, bgm: profile.bgm, signal: new AbortController().signal, onProgress() {} })).file;
            logo?.close();
            const elapsed = performance.now() - started;
            const stage = name => getTimings().find(entry => entry.stage === name)?.durationMs;
            return { ms: Math.round(elapsed), drawMs: stage("video-draw"), encodeMs: stage("video-encode") };
          }, { profile, duration }).finally(() => clearInterval(sampler));
          const after = await resources(cdp);
          const destination = join(dir, profile.name + (profile.mp3 ? ".mp3" : ".mp4"));
          const download = page.waitForEvent("download");
          await page.evaluate(() => {
            const link = document.createElement("a");
            link.href = URL.createObjectURL(window.output);
            link.download = "retro.mp4";
            link.click();
          });
          await (await download).saveAs(destination);
          if (bgmTest && round === rounds - 1 && process.env.BGM_OUTPUT_DIR) {
            copyFileSync(destination, join(process.env.BGM_OUTPUT_DIR, profile.name + (profile.mp3 ? ".mp3" : ".mp4")));
          }
          const { streams, format } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", destination]));
          const video = streams.find(stream => stream.codec_type === "video");
          const audio = streams.find(stream => stream.codec_type === "audio");
          if (profile.mp3) {
            assert.equal(video, undefined);
            assert.deepEqual([audio.codec_name, audio.sample_rate], ["mp3", "48000"]);
          } else {
            assert.deepEqual([video.codec_name, video.width, video.height, video.r_frame_rate],
              ["h264", profile.width, profile.height, profile.fps + "/1"]);
            assert.deepEqual([audio.codec_name, audio.profile, audio.sample_rate], ["aac", "LC", "48000"]);
            assert.ok(Math.abs(Number(video.duration) - Number(audio.duration)) <= 1 / profile.fps + 0.025);
          }
          execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", destination, "-f", "null", "-"]);
          const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", destination, "-map", "0:a:0", "-c:a", "pcm_s16le", "-f", "hash", "-"]);
          const key = bgmTest ? profile.name : profile.short ? "short" : "feature";
          if (!audioHashes.has(key)) audioHashes.set(key, pcm.toString());
          assert.equal(pcm.toString(), audioHashes.get(key));
          if (bgmTest && round === rounds - 1) {
            const counterpart = key.replace(/wet|dry/, match => match === "dry" ? "wet" : "dry");
            if (audioHashes.has(counterpart)) assert.notEqual(pcm.toString(), audioHashes.get(counterpart));
          }
          assert.deepEqual(external, []);
          console.log(JSON.stringify({ profile: profile.name, round: round + 1, ...timings, bytes: Number(format.size),
            cpuSec: +(after.cpu - before.cpu).toFixed(3), peakDeltaKiB: Math.max(peak, after.rssKiB) - before.rssKiB,
            frames: video ? Number(video.nb_frames) : null, audioHash: pcm.toString().trim() }));
        } finally { await browser.close(); }
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
