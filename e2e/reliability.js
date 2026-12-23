// 失敗の内訳が、実際の台帳(IndexedDB)から画面に出るか。
//
// 単体試験は集計の計算を見る。ここは**保存されたものが実際に読めるか**を見る。
// 台帳の形が変わっていれば、計算が正しくても画面には何も出ない。
const { chromium } = require("playwright");
const PORT = process.argv[2] || "4319";

const MODELS = { models: [{ name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] }] };

(async () => {
  const browser = await chromium.launch({ executablePath: "/opt/pw-browsers/chromium" });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  page.on("pageerror", (e) => console.log("PAGE ERROR:", e.message));
  const fails = [];

  await page.route("**/generativelanguage.googleapis.com/**", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MODELS) }));

  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForTimeout(1200);

  // 台帳に、原因の違う失敗を直接書き込む。
  // アプリ側の保存経路と同じデータベース・同じ形を使う。
  console.log("=== 台帳に記録を仕込む ===");
  const planted = await page.evaluate(async () => {
    const open = () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("podcast-br-budget-v1", 1);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains("budget")) req.result.createObjectStore("budget");
        };
      });
    const db = await open();
    const read = () =>
      new Promise((resolve) => {
        const r = db.transaction("budget", "readonly").objectStore("budget").get("state");
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => resolve(undefined);
      });
    const current = (await read()) ?? { settings: { mode: "free", usdJpy: 0, taxPercent: 10, fxMarginPercent: 5, planned: 0 },
      entries: [], operating: [], actual: {} };
    const now = Date.now();
    const base = (over) => ({
      id: crypto.randomUUID(), at: now - 3600_000, finishedAt: now - 3600_000 + 900,
      month: "2026-12", mode: "free", state: "free", purpose: "metadata", attempt: 1,
      reserved: 0, estimate: 0, elapsedMs: 900, status: 200, success: true, ...over,
    });
    current.entries = [
      ...(current.entries ?? []),
      base({}), base({}), base({}), base({}), base({}), base({}),
      base({ status: 503, success: false, state: "no-charge" }),
      base({ status: 503, success: false, state: "no-charge" }),
      base({ status: 429, success: false, state: "no-charge" }),
      base({ status: 200, success: false, error: "MaxTokens", purpose: "captions" }),
      base({ status: undefined, success: false, error: "TimeoutError", purpose: "transcript" }),
      base({ status: undefined, success: false, error: "AbortError" }),
    ];
    await new Promise((resolve, reject) => {
      const tx = db.transaction("budget", "readwrite");
      tx.objectStore("budget").put(current, "state");
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    return current.entries.length;
  });
  console.log(`  仕込んだ件数: ${planted}（うち失敗5件・中断1件）`);

  await page.reload();
  await page.waitForTimeout(900);
  await page.click("nav button:has-text('設定')").catch(() => {});
  await page.waitForTimeout(600);

  console.log("\n=== 設定画面に出るか ===");
  const panel = page.locator("details").filter({ hasText: "生成の成功率と失敗の内訳" });
  if (!(await panel.count())) {
    fails.push("内訳の欄が設定画面に無い");
  } else {
    await panel.locator("summary").click();
    await page.waitForTimeout(1200);
    const text = (await panel.innerText()).replace(/\s+/g, " ");
    console.log("  表示:", text.slice(0, 220));

    // 成功6 / 失敗5 / 中断1 → 成功率 6/11 = 54.5%
    if (!text.includes("54.5%")) fails.push(`成功率が合わない（期待 54.5%）: ${text.slice(0, 120)}`);
    if (!text.includes("中断 1件")) fails.push("中断を別に数えていない");
    for (const cause of ["混雑", "1分あたりの上限", "出力が途中で終了", "タイムアウト"]) {
      if (!text.includes(cause)) fails.push(`原因「${cause}」が出ていない`);
    }
    if (!text.includes("captions") || !text.includes("transcript")) {
      fails.push("処理ごとの内訳が出ていない");
    }
    // 打ち手が添えてあるか
    if (!text.includes("空いているモデルへ移る")) fails.push("打ち手が出ていない");
  }

  console.log("\n=== 再読み込みしても残るか ===");
  await page.reload();
  await page.waitForTimeout(900);
  await page.click("nav button:has-text('設定')").catch(() => {});
  await page.waitForTimeout(600);
  const again = page.locator("details").filter({ hasText: "生成の成功率と失敗の内訳" });
  await again.locator("summary").click();
  await page.waitForTimeout(1200);
  const kept = (await again.innerText()).includes("54.5%");
  console.log("  再読み込み後:", kept ? "残っている" : "消えた");
  if (!kept) fails.push("再読み込みで消える（永続化できていない）");

  await panel.first().screenshot({ path: "reliability.png" }).catch(() => {});
  await browser.close();
  console.log(fails.length ? "\nFAIL:\n- " + fails.join("\n- ") : "\nOK: 失敗の内訳を台帳から読めている");
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error("FAIL:", e); process.exit(1); });
