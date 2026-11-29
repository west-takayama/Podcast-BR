// Run against an extracted Actions ZIP served by a local static HTTP server.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { chromium } = require("playwright");

const root = process.argv[2];
const base = new URL(process.argv[3]);
const files = readdirSync(join(root, "assets"));
const worker = files.find(name => /^encoder\.worker-.*\.js$/.test(name));
const longVideo = files.find(name => /^longVideo-.*\.js$/.test(name));
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", ...args]);
const temp = mkdtempSync(join(tmpdir(), "distribution-test-"));
let wav;
try {
  const filename = join(temp, "synthetic.wav");
  ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100", "-t", "4", filename);
  wav = readFileSync(filename);
} finally {
  rmSync(temp, { recursive: true });
}
// AAC is a test fixture for Linux Chromium. Its packets describe the same four-second PCM input.
// The deployed app and its VideoEncoder, MP4 muxer and OPFS writer are unchanged.
const adts = execFileSync("ffmpeg", ["-v", "error", "-f", "wav", "-i", "pipe:0",
  "-c:a", "aac", "-b:a", "96k", "-f", "adts", "pipe:1"], { input: wav });
const packets = [];
for (let offset = 0; offset < adts.length;) {
  assert.equal(adts[offset], 0xff);
  const size = ((adts[offset + 3] & 3) << 11) | (adts[offset + 4] << 3) | (adts[offset + 5] >> 5);
  assert.ok(size >= 7 && offset + size <= adts.length);
  packets.push([...adts.subarray(offset + 7, offset + size)]);
  offset += size;
}

(async () => {
  const browser = await chromium.launch(require("./browser-options"));
  try {
    const page = await browser.newPage({ acceptDownloads: true, serviceWorkers: "block" });
    const external = [], loaded = new Set(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => { if (response.ok()) loaded.add(new URL(response.url()).pathname); });
    await page.route("**/*", route => {
      if (new URL(route.request().url()).origin === base.origin) return route.continue();
      external.push(route.request().url());
      return route.abort();
    });
    await page.goto(base.href);
    await page.locator("#root button").first().waitFor();
    const mp3Download = page.waitForEvent("download");
    void mp3Download.catch(() => {});
    await page.evaluate(async ({ worker, wav }) => {
      window.downloadFixture = (blob, name) => {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = name;
        link.click();
      };
      const file = new File([new Uint8Array(wav)], "synthetic.wav", { type: "audio/wav" });
      window.syntheticFile = file;
      const encoder = new Worker(new URL(`./assets/${worker}`, location.href), { type: "module" });
      try {
        const mp3 = await new Promise((resolve, reject) => {
          encoder.onerror = event => reject(new Error(event.message));
          encoder.onmessage = ({ data }) => {
            if (data.type === "error") reject(new Error(data.message));
            if (data.type === "done") resolve(data.mp3);
          };
          encoder.postMessage({ file, purpose: "publish", mono: true, bitrate: 64, dsp: {} });
        });
        window.downloadFixture(new Blob([mp3], { type: "audio/mpeg" }), "synthetic.mp3");
      } finally { encoder.terminate(); }
    }, { worker, wav: [...wav] });
    const mp3 = await (await mp3Download).path();
    assert.ok([...loaded].some(path => /\/codec\/studio\.wasm$/.test(path)), "release WASM must be requested");
    ffmpeg("-xerror", "-i", mp3, "-f", "null", "-");
    assert.equal(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name",
      "-of", "csv=p=0", mp3], { encoding: "utf8" }).trim(), "mp3");

    const mp4Download = page.waitForEvent("download");
    void mp4Download.catch(() => {});
    await page.evaluate(async ({ longVideo, packets }) => {
      globalThis.AudioEncoder = class {
        static async isConfigSupported(config) {
          return { config, supported: config.codec === "mp4a.40.2" &&
            config.numberOfChannels === 1 && config.sampleRate === 44100 };
        }
        constructor({ output }) { this.output = output; }
        state = "unconfigured";
        encodeQueueSize = 0;
        samples = 0;
        configure() { this.state = "configured"; }
        encode(data) { this.samples += data.numberOfFrames; }
        close() { this.state = "closed"; }
        async flush() {
          if (this.samples !== 4 * 44100) throw new Error(`Unexpected AAC input: ${this.samples}`);
          for (const [i, data] of packets.entries()) {
            const start = Math.round(i * 1024e6 / 44100);
            const end = Math.round((i + 1) * 1024e6 / 44100);
            this.output(new EncodedAudioChunk({ type: "key", timestamp: start, duration: end - start, data: new Uint8Array(data) }),
              i === 0 ? { decoderConfig: { codec: "mp4a.40.2", sampleRate: 44100, numberOfChannels: 1,
                description: new Uint8Array([0x12, 0x08]) } } : undefined);
          }
        }
      };
      const { generateLongVideo } = await import(new URL(`./assets/${longVideo}`, location.href));
      const output = await generateLongVideo({
        file: window.syntheticFile, title: "合成素材", number: "1", height: 360, signal: new AbortController().signal,
        onProgress() {},
      });
      window.downloadFixture(output.file, "synthetic.mp4");
    }, { longVideo, packets });
    const mp4 = await (await mp4Download).path();
    const { streams } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", mp4]));
    const video = streams.find(stream => stream.codec_type === "video");
    const audio = streams.find(stream => stream.codec_type === "audio");
    assert.deepEqual([video.codec_name, video.width, video.height, video.r_frame_rate, video.nb_frames, audio.codec_name],
      ["h264", 640, 360, "24/1", "96", "aac"]);
    assert.ok(Math.abs(Number(video.duration) - Number(audio.duration)) < 0.06);
    ffmpeg("-xerror", "-i", mp4, "-f", "null", "-");
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
    console.log(`ZIP runtime: MP3 generation, download and decode passed. MP4 360p/24fps, 96 frames, video ${video.duration}s, AAC ${audio.duration}s, download and decode passed. External requests: 0.`);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
