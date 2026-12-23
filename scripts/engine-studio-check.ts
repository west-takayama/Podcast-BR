// STUDIO の画面と、配布する Code.gs を、同じ偽の Drive につないで往復させる。
//   npm run build && node scripts/build-engine.mjs && npx tsx scripts/engine-studio-check.ts
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { World, sha } from "./engine-world";

const require = createRequire(import.meta.url), { chromium } = require("playwright");
const port = process.env.E2E_PORT ?? "4337", shots = process.env.SHOTS;
const server = spawn("npx", ["vite", "preview", "--port", port, "--strictPort"], { stdio: "ignore", detached: true });
const stop = () => { try { process.kill(-server.pid!); } catch { /* 終了済み */ } };
process.on("exit", stop);
const ok = (name: string) => console.log(`  ok   ${name}`);

for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://localhost:${port}/`)).ok) break; } catch { /* 起動待ち */ } await new Promise(resolve => setTimeout(resolve, 250)); }
const world = new World(new Date(Math.floor(Date.now() / 600_000) * 600_000).toISOString());
world.tick(0);
const browser = await chromium.launch(require("../e2e/browser-options.js"));
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: shots ? 2 : 1, serviceWorkers: "block" });
  page.setDefaultTimeout(8000);
  const errors: string[] = [], foreign: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(String(error)));
  page.on("dialog", (dialog: any) => dialog.accept());
  // 画面側の時計も、エンジンと同じ時刻で進める。
  await page.clock.install({ time: new Date(world.now) });
  // tsx が関数に補助コードを足すため、画面へは文字列で渡す。
  await page.addInitScript({ content: `{
    const chain = () => new Proxy({}, { get: () => () => chain() });
    window.gapi = {};
    window.google = { accounts: { oauth2: { initTokenClient: config => ({ requestAccessToken: () => config.callback({ access_token: "studio-fixture", expires_in: 360000 }) }) } },
      picker: { ViewId: { FOLDERS: "f", DOCS: "d" }, Action: { PICKED: "picked", CANCEL: "cancel" }, DocsView: function () { return chain(); },
        PickerBuilder: function () {
          const state = {}, self = { setTitle: value => { state.title = value; return self; }, setCallback: value => { state.callback = value; return self; },
            build: () => ({ setVisible: on => { if (on) window.pick(state.title).then(id => state.callback({ action: "picked", docs: [{ id }] })); }, dispose() {} }) };
          for (const name of ["addView", "setOAuthToken", "setDeveloperKey", "setAppId", "setOrigin"]) self[name] = () => self;
          return self;
        } } };
  }` });
  const picks: string[] = [];
  await page.exposeFunction("pick", (title: string) => { picks.push(title); return title.includes("engine-status") ? world.id("STATUS") : title.includes("操作") ? world.id("COMMANDS") : world.id("INTAKE"); });
  await page.route((url: URL) => url.hostname !== "localhost", async (route: any) => {
    const request = route.request();
    if (!request.url().startsWith("https://www.googleapis.com/")) { foreign.push(request.url()); return route.abort(); }
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*", "access-control-expose-headers": "Location" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const reply = world.browser(request.method(), request.url(), request.headers(), request.postDataBuffer() ?? Buffer.alloc(0));
    return route.fulfill({ status: reply.status, headers: { ...cors, ...reply.headers }, body: reply.body ?? "" });
  });
  await page.goto(`http://localhost:${port}/`);
  await page.getByLabel("OAuthクライアントID").fill("fixture.apps.googleusercontent.com");
  await page.getByLabel("Google Cloudプロジェクト番号").fill("123456");
  await page.getByLabel("Picker用ブラウザ制限キー").fill("no-real-key");
  await page.getByRole("button", { name: "Google接続設定を保存" }).click();
  await page.getByRole("button", { name: "Googleに接続", exact: true }).click();
  await page.getByText(/接続済み/).first().waitFor();
  await page.getByRole("button", { name: "投稿", exact: true }).click();
  await page.getByRole("button", { name: "状態ファイルを選んで接続" }).click();
  await page.getByText("模擬運転(SNSには投稿しません)").waitFor();
  ok("状態ファイルを選ぶと、模擬運転と表示される");

  // 実際の漫画と同じ 1086×1448(3:4)のPNG
  const png = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=1086x1448:rate=1", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]);
  await page.getByText("投稿セットを作る").click();
  await page.getByLabel(/^制作ID/).fill("COMIC-900");
  await page.getByLabel(/^素材/).setInputFiles({ name: "comic.png", mimeType: "image/png", buffer: png });
  await page.getByText(/余白を足しました/).waitFor();
  await page.getByLabel("題名").fill("合成の漫画");
  await page.getByLabel("投稿セットの投稿文").fill("合成の投稿文です。");
  assert.equal(await page.getByRole("button", { name: "受付に置く" }).isDisabled(), true);
  await page.getByRole("checkbox", { name: "第三者の権利を確認した" }).check();
  await page.getByLabel("投稿セットの生成AI表示").selectOption("none");
  if (shots) await page.screenshot({ path: `${shots}/engine-form.png`, fullPage: true });
  world.uploadSize = [1159, 1448];
  await page.getByRole("button", { name: "受付に置く" }).click();
  await page.getByText("受付に置きました。次の実行で検査し、一覧に出ます。").waitFor();
  const image = [...world.files.values()].find(file => file.name.startsWith("COMIC-900-"))!, post = JSON.parse([...world.files.values()].find(file => file.name === "COMIC-900.post.json")!.data.toString());
  assert.equal(image.mimeType, "image/jpeg");
  assert.equal(post.media.sha256, sha(image.data));
  assert.ok(post.media.width / post.media.height >= 0.8, `${post.media.width}x${post.media.height}`);
  ok(`3:4のPNGを、切り抜かずに4:5のJPEG(${post.media.width}×${post.media.height})へ整えて置く`);
  // 端の画素が余白の白で、中央に元の絵が残っているか
  const pixels = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { input: image.data, maxBuffer: 64 << 20 });
  const at = (x: number, y: number) => [...pixels.subarray((y * post.media.width + x) * 3, (y * post.media.width + x) * 3 + 3)];
  assert.ok(at(3, 700).every(value => value > 245) && at(post.media.width - 4, 700).every(value => value > 245));
  assert.ok(at(45, 300).some(value => value < 200) || at(60, 300).some(value => value < 200));
  ok("左右は白い余白で、元の絵は端まで残っている");

  const refresh = async () => { await page.clock.setFixedTime(new Date(world.now)); await page.getByRole("button", { name: "最新にする" }).click(); await page.getByText("最新の状態を読みました。").waitFor(); };
  world.tick(); await refresh();
  await page.getByText("Instagram · 承認待ち", { exact: false }).first().waitFor();
  if (shots) await page.screenshot({ path: `${shots}/engine-approval.png`, fullPage: true });
  await page.getByRole("button", { name: "この内容・日時で承認" }).click();
  await page.getByText("承認を送りました。", { exact: true }).waitFor();
  world.tick(); await refresh();
  assert.equal(world.job("COMIC-900", "instagram")!.state, "scheduled");
  ok("画面の承認がエンジンに届き、模擬の予約まで進む");

  await page.getByRole("button", { name: "緊急停止" }).click();
  await page.getByText(/緊急停止を依頼しました。/).first().waitFor();
  world.tick(); await refresh();
  await page.getByText(/緊急停止中です。/).first().waitFor();
  assert.equal(world.job("COMIC-900", "instagram")!.state, "cancelled");
  assert.ok(world.ledger.paused);
  ok("緊急停止で、予約済みの投稿も取り下げられる");
  await page.getByRole("button", { name: "再開する" }).click();
  world.tick(); await refresh();
  assert.equal(world.ledger.paused, null);
  ok("再開できる");
  assert.deepEqual(picks.map(title => title.replace(/^投稿エンジンの/, "")), ["engine-status.json を選んでください。", "「受付」フォルダを選択してください。", "「操作」フォルダを選択してください。"]);
  ok("フォルダの許可を求めるのは、それぞれ最初の1回だけ");
  world.now += 2 * 3_600_000; await refresh();
  await page.getByText(/エンジンが止まっている可能性/).waitFor();
  ok("更新が1時間止まると知らせる");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
  assert.deepEqual(foreign.filter(url => !url.includes("fonts")), []);
  ok("横はみ出し・例外・Drive以外への通信なし");
  console.log("\nOK: STUDIOと投稿エンジンの往復");
} finally { await browser.close(); stop(); }
