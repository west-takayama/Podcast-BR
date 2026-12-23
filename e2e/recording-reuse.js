// 長い MP3 の終わり近くを続けて使うとき、毎回あたまから読み直していないか。
// MP3 には目次が無く、開き直すと55分の場所まで数え直すので、長い回ほど待たせる。
const { chromium } = require("playwright");
const { execFileSync } = require("child_process");
const { mkdtempSync, rmSync } = require("fs");
const { tmpdir } = require("os");
const path = require("path");

const ORIGIN = process.env.CONNECT_ORIGIN || `http://127.0.0.1:${process.argv[2] || "4219"}`;
const fail = (message) => { throw new Error(message); };

(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "reuse-"));
  const browser = await chromium.launch(require("./browser-options"));
  try {
    const mp3 = path.join(dir, "long.mp3");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "aevalsrc=0.3*sin(2*PI*(200+t/4)*t):s=44100", "-t", "600", "-ac", "2", "-c:a", "libmp3lame", "-compression_level", "9", "-b:a", "320k", mp3]);
    const page = await browser.newPage({ serviceWorkers: "block" });
    await page.goto(ORIGIN);
    await page.evaluate(() => { const field = document.createElement("input"); field.type = "file"; field.id = "fixture"; document.body.append(field); });
    await page.locator("#fixture").setInputFiles(mp3);
    const result = await page.evaluate(async () => {
      const { inspectClipSource, createCaptionPreview, prepareCaptionAudio } = await import("/src/lib/video/clip.ts");
      const file = document.querySelector("#fixture").files[0];
      const hash = async (blob) => new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())).join();

      // 読んだ場所を記録する。broken の間は読み込みを失敗させる
      let starts = [], broken = false;
      const slice = Blob.prototype.slice;
      Blob.prototype.slice = function (start = 0, ...rest) {
        if (this === file) { if (broken) throw new DOMException("読めません", "NotReadableError"); starts.push(start); }
        return slice.call(this, start, ...rest);
      };
      const use = async (work) => { starts = []; const value = await work(); return { value, first: starts.length ? Math.min(...starts) / file.size : 1 }; };

      const opened = await use(() => inspectClipSource(file));
      const again = await use(() => createCaptionPreview(file, 550, 560));
      const captions = await use(() => prepareCaptionAudio(file, 575, 585));
      const both = await use(() => Promise.all([createCaptionPreview(file, 550, 560), createCaptionPreview(file, 450, 460)]));

      broken = true;
      const failed = await createCaptionPreview(file, 150, 160).then(() => false, () => true);
      broken = false;
      const recovered = await use(() => createCaptionPreview(file, 550, 560));
      return {
        duration: opened.value.durationSec, opened: opened.first, again: again.first, captions: captions.first,
        captionBytes: captions.value.wav.byteLength, failed, recovered: recovered.first,
        same: new Set([await hash(again.value), await hash(both.value[0]), await hash(recovered.value)]).size === 1,
        different: await hash(both.value[1]) !== await hash(both.value[0]),
      };
    });
    if (Math.abs(result.duration - 600) > 0.2) fail(`長さが違います: ${result.duration}`);
    if (result.opened !== 0) fail("最初は、あたまから読むはずです");
    if (result.again < 0.8 || result.captions < 0.8) fail(`終わり近くを使うのに、手前から読み直しています: ${JSON.stringify(result)}`);
    if (result.captionBytes !== 44 + 10 * 16000 * 2) fail(`字幕用の音声の長さが違います: ${result.captionBytes}`);
    if (!result.failed) fail("読めないときは、失敗として返すはずです");
    if (result.recovered !== 0) fail("失敗したあとは、開き直すはずです");
    if (!result.same) fail("同じ区間なのに、音が違います");
    if (!result.different) fail("違う区間なのに、同じ音が返りました");
    console.log("OK: 長い MP3 を開き直さず、同時に使っても同じ音で、読めなかったあとは開き直す");
  } finally {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
