import { defineConfig, loadEnv } from "vite";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { serviceWorker } from "./sw-plugin";

// GitHub Pages はサブパス配信のため相対パスでビルドする
export default defineConfig(({ mode }) => {
  const distribution = mode === "distribution";
  checkStagingFolders(loadEnv(mode, process.cwd(), "VITE_"));
  if (distribution && !["public/codec/lame.mjs", "public/codec/studio.wasm", "public/licenses/sources/rebuild-lame.sh"].every(path => existsSync(path))) {
    throw new Error("Run scripts/prepare-distribution-codec.sh before building the distribution.");
  }
  return {
    base: "./",
    // Prepare lazy test dependencies before opening the browser so Vite
    // cannot reload a CONNECT job as its encoder worker starts.
    optimizeDeps: process.env.CONNECT_E2E === "1"
      ? { noDiscovery: true, include: ["react", "react-dom/client", "mediabunny", "@mediabunny/aac-encoder", "@mediabunny/mp3-encoder"] }
      : undefined,
    server: process.env.CONNECT_E2E === "1" ? { hmr: false } : undefined,
    resolve: distribution ? { alias: {
      "@mediabunny/mp3-encoder": fileURLToPath(new URL("./third-party/lame/packages/mp3-encoder/src/index.ts", import.meta.url)),
    } } : undefined,
    plugins: mode === "private" ? [react()] : [react(), serviceWorker(distribution)],
    // Worker が WASM エンコーダを動的に読み込むため、コード分割できる ES 形式にする
    worker: { format: "es" },
  };
});

// A staging build for device tests must keep test files out of the real 01_投稿候補 and 04_ショート動画.
// It names both test folders; a partial, malformed or production setting stops the build.
function checkStagingFolders(env: Record<string, string>) {
  const production = ["14tBUxITSF8mdAx5eAtBqZvGeKbSq-oqu", "1DULFq2icNQ0WPKk9Vq0ju0inH0QhZeCq"];
  const ids = [env.VITE_CANDIDATE_FOLDER_ID, env.VITE_POSTING_FOLDER_ID];
  if (ids.every(id => !id)) return;
  if (!ids.every(id => id && /^[\w-]{10,200}$/.test(id)) || ids[0] === ids[1] || ids.some(id => production.includes(id!))) {
    throw new Error("Staging build: set both VITE_CANDIDATE_FOLDER_ID and VITE_POSTING_FOLDER_ID to two different test folder IDs, never 01_投稿候補 or 04_ショート動画.");
  }
}
