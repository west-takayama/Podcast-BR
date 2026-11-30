import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { serviceWorker } from "./sw-plugin";

// GitHub Pages はサブパス配信のため相対パスでビルドする
export default defineConfig(({ mode }) => {
  const distribution = mode === "distribution";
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
