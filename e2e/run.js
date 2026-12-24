// 画面ごしの検証をまとめて走らせる。
//
// 単体テスト(npm test)は部品の正しさを見る。こちらは**出来上がった物**を見る。
// 書き出した動画の画素と音、Drive へ渡した3点の中身、端末に残る履歴、画面の寸法。
// これまで見つかった不具合のほとんどは、ここでしか見えないものだった。
//
//   node e2e/run.js            全部
//   node e2e/run.js screens    1つだけ
//   E2E_JOBS=1 node e2e/run.js 順番に(遅い端末で待ち時間切れになるとき)
//   PREVIOUS_DIST=<公開版の dist> node e2e/run.js migration   版の切り替えと切り戻し
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const HERE = __dirname, ROOT = path.join(HERE, "..");
const PORT = process.env.E2E_PORT || "4218", DEV_PORT = String(Number(PORT) + 1);
const JOBS = Number(process.env.E2E_JOBS || 3);
const DEV = `http://127.0.0.1:${DEV_PORT}`;

/** dist を見るもの */
const BUILT = [
  "unified-production", // 作成からショートの書き出しまで通し
  "screens",            // 4画面の巡回と寸法
  "recovery",           // 混雑・上限・壊れた応答からの復帰
  "resume",             // 通信切れ・途中で閉じた画面からの続き
  "archive",            // 履歴の回からショートを作る
  "shorts-batch",       // まとめて書き出し・取り消し・再試行
  "drive-save",         // Drive の候補保存
  "backup-audit",       // 控えの書き出しと読み込み
  "clip-align",         // 切り抜きが頼んだ場所か
  "reliability",        // 失敗の内訳が台帳から読めるか
  "leftover-videos",    // 前の制作の動画の整理。選んだ動画だけが消えるか
  "migration",          // 公開版 → 新版 → 公開版
];
/** 開発サーバー越しに部品を直接呼ぶもの */
const SERVED = [
  "posting-delivery",       // PUBLISHER へ渡す MP4・TXT・JSON
  "history-caption-race",   // 字幕の保存と編集が重なったとき
  "budget",                 // 予算の上限と台帳
  "music-studio",
  "saved-transcript",
  "recording-reuse",        // 長い MP3 を毎回あたまから読み直さないか
  "connect-drive",          // CONNECT の一巡(制作指示つき)
  "connect-drive-v3",       // 同じ一巡を、以前の形式の指示で
  "connect-drive-legacy",
  "connect-drive-settings",
];
/** 同じ台本を、条件を変えて回すもの */
const VARIANTS = {
  "connect-drive-v3": ["connect-drive", { CONNECT_DIRECTION: "0", CONNECT_V3: "1" }],
  "connect-drive-legacy": ["connect-drive", { CONNECT_DIRECTION: "0", CONNECT_LONG: "1" }],
};
/** 速さを測るもの。ほかと同時に走らせない */
const ALONE = ["load"];
const ALL = [...BUILT, ...SERVED, ...ALONE];

const env = {
  ...process.env,
  // 文字コードの指定がない環境では、日本語名のダウンロードが化けて落ちる
  LC_ALL: process.env.LC_ALL || "C.UTF-8",
  BUDGET_TEST_URL: DEV + "/", HISTORY_TEST_URL: DEV + "/", MUSIC_ORIGIN: DEV, CONNECT_ORIGIN: DEV,
  HISTORY_TEST_ROUNDS: process.env.HISTORY_TEST_ROUNDS || "4",
  CONNECT_DIRECTION: process.env.CONNECT_DIRECTION || "1",
};

const servers = [];
function serve(args, extra = {}) {
  const child = spawn("npx", ["vite", ...args, "--strictPort"], { cwd: ROOT, stdio: "ignore", detached: true, env: { ...env, ...extra } });
  servers.push(child);
}
const stop = () => { for (const child of servers.splice(0)) try { process.kill(-child.pid); } catch { /* すでに終わっている */ } };
process.on("exit", stop);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));

async function ready(url) {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* まだ */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`${url} が上がりませんでした。`);
}

function runOne(name) {
  const started = Date.now(), [file, extra] = VARIANTS[name] ?? [name, {}];
  return new Promise(resolve => {
    const child = spawn("node", [`${file}.js`, name === "posting-delivery" ? DEV : PORT], { cwd: HERE, env: { ...env, ...extra } });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { out += data; });
    const timer = setTimeout(() => { out += "\n4分で終わらなかったので止めました"; child.kill("SIGKILL"); }, 240_000);
    child.on("close", code => {
      clearTimeout(timer);
      const lines = out.split("\n").filter(line => line.trim());
      console.log(`${code === 0 ? "✓" : "✗"} ${name.padEnd(23)} ${String(Math.round((Date.now() - started) / 1000)).padStart(3)}秒  ${(lines.filter(line => /^OK/.test(line)).at(-1) ?? "").slice(0, 100)}`);
      if (code === 0) for (const line of lines.filter(line => /^MOCK |操作できるまで/.test(line))) console.log("    " + line);
      else console.log(lines.slice(-14).map(line => "    " + line).join("\n"));
      resolve(code === 0);
    });
  });
}

(async () => {
  try { require.resolve("playwright"); } catch {
    console.error("playwright が入っていません。`npm ci` のあと、必要なら `npx playwright install chromium` を実行してください。");
    process.exit(1);
  }
  const want = process.argv.slice(2), unknown = want.filter(name => !ALL.includes(name));
  if (unknown.length) {
    console.error(`知らない名前です: ${unknown.join(" ")}\n使えるのは: ${ALL.join(" ")}`);
    process.exit(1);
  }
  const chosen = names => want.length ? names.filter(name => want.includes(name)) : names;
  if (chosen([...BUILT, ...ALONE]).length && !fs.existsSync(path.join(ROOT, "dist", "index.html"))) {
    console.error("先に `npm run build` を実行してください。");
    process.exit(1);
  }
  if (!fs.existsSync(path.join(HERE, "speechlike.wav"))) spawnSync("node", ["make-fixtures.js"], { cwd: HERE, stdio: "inherit" });

  if (chosen([...BUILT, ...ALONE]).length) { serve(["preview", "--port", PORT]); await ready(`http://localhost:${PORT}/`); }
  if (chosen(SERVED).length) {
    serve(["--mode", "private", "--host", "127.0.0.1", "--port", DEV_PORT], { CONNECT_E2E: "1", VITE_CONNECT_FOLDER_ID: "fixture-connect-folder" });
    await ready(DEV + "/");
  }

  const failed = [], queue = chosen([...BUILT, ...SERVED]);
  await Promise.all(Array.from({ length: JOBS }, async () => {
    for (let name; (name = queue.shift());) if (!await runOne(name)) failed.push(name);
  }));
  for (const name of chosen(ALONE)) if (!await runOne(name)) failed.push(name);
  stop();
  console.log(failed.length ? `\n❌ 落ちた: ${failed.join(" ")}` : `\n✅ ${chosen(ALL).length}本すべて通過`);
  process.exit(failed.length ? 1 : 0);
})().catch(error => { console.error(error.message); process.exit(1); });
