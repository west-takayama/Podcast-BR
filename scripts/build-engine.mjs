// 投稿エンジンを Apps Script に貼り付けられる1ファイルにまとめる。
//   node scripts/build-engine.mjs [出力先]
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] ?? "dist-engine";
mkdirSync(out, { recursive: true });
const entries = ["tick", "setup", "startSchedule", "stopSchedule", "emergencyStop"];
await build({
  entryPoints: ["engine/gas/main.ts"], bundle: true, format: "iife", globalName: "Engine", target: "es2019", charset: "utf8", legalComments: "none",
  outfile: join(out, "Code.gs"), logLevel: "warning",
  banner: { js: "// BRIDGE RADIO 投稿エンジン。engine/ から自動生成。直接書き換えないでください。" },
  footer: { js: entries.map(name => `function ${name}() { const result = Engine.${name}(); console.log(result); return result; }`).join("\n") },
});
const scopes = ["drive.readonly", "drive.file", "spreadsheets.readonly", "script.external_request", "script.scriptapp", "userinfo.email"];
const manifest = extra => JSON.stringify({ timeZone: "Asia/Tokyo", exceptionLogging: "STACKDRIVER", runtimeVersion: "V8",
  oauthScopes: [...scopes, ...extra].map(scope => `https://www.googleapis.com/auth/${scope}`) }, null, 2) + "\n";
// 模擬のあいだは、投稿やメールの権限を求めない。
writeFileSync(join(out, "appsscript.json"), manifest([]));
writeFileSync(join(out, "appsscript.live.json"), manifest(["youtube", "script.send_mail"]));
const names = ["Code.gs", "appsscript.json", "appsscript.live.json"];
writeFileSync(join(out, "SHA256SUMS"), names.map(name => `${createHash("sha256").update(readFileSync(join(out, name))).digest("hex")}  ${name}`).join("\n") + "\n");
console.log(readFileSync(join(out, "SHA256SUMS"), "utf8"));
