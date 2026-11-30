export async function renderEpisodeMp3(file: File, bgm: boolean, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  if (!bgm && (file.type === "audio/mpeg" || /\.mp3$/i.test(file.name))) return file.slice(0, file.size, "audio/mpeg");
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../lib/encoder.worker.ts", import.meta.url), { type: "module" });
    const stop = () => {
      worker.terminate();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => { stop(); reject(signal.reason); };
    const fail = () => { stop(); reject(new Error("本編MP3を書き出せませんでした。")); };
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = fail;
    worker.onmessage = ({ data }) => {
      if (data.type === "error") return fail();
      if (data.type === "done") {
        stop();
        resolve(new Blob([data.mp3], { type: "audio/mpeg" }));
      }
    };
    worker.postMessage({ file, purpose: "mp3-only", bitrate: 128, bgm });
  });
}
