// Checks a staging build for device tests: it must name both test folders and hold no production folder ID,
// so nothing it does can reach 01_投稿候補 or 04_ショート動画. Usage: node scripts/check-staging-build.mjs [dist]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "dist";
const production = { "01_投稿候補": "14tBUxITSF8mdAx5eAtBqZvGeKbSq-oqu", "04_ショート動画": "1DULFq2icNQ0WPKk9Vq0ju0inH0QhZeCq" };
const staging = [process.env.VITE_CANDIDATE_FOLDER_ID, process.env.VITE_POSTING_FOLDER_ID];
if (!staging.every(Boolean)) throw new Error("Set the same VITE_CANDIDATE_FOLDER_ID and VITE_POSTING_FOLDER_ID used for the build.");
const files = [];
const walk = dir => readdirSync(dir).forEach(name => statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : files.push(join(dir, name)));
walk(root);
const text = files.filter(file => /\.(js|html|json|webmanifest)$/.test(file)).map(file => readFileSync(file, "utf8")).join("\n");
for (const [name, id] of Object.entries(production)) {
  if (text.includes(id)) throw new Error(`The staging build still holds the ${name} folder ID.`);
}
for (const id of staging) if (!text.includes(id)) throw new Error(`The staging build does not use the test folder ${id}.`);
console.log("OK: staging build names only the test folders; no production folder ID");
