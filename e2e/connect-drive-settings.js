const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const origin = process.env.CONNECT_ORIGIN || "http://127.0.0.1:4383";
const url = origin + "/scripts/connect-drive/";
const browserName = process.env.CONNECT_BROWSER || "chromium";
const fields = { clientId: "fixture.apps.googleusercontent.com", project: "123456", pickerKey: "fixture-picker" };
const key = "studio-drive-public-config";

(async () => {
  const browser = await (browserName === "webkit" ? webkit : chromium).launch(browserName === "webkit" ? {} : require("./browser-options"));
  const context = async (blocked = false) => {
    const context = await browser.newContext();
    await context.addInitScript(({ blocked, key }) => {
      window.google = { accounts: {}, picker: {} };
      window.gapi = {};
      if (blocked) {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === key) return; // simulate a write that appears successful but is not persisted
          return setItem.call(this, name, value);
        };
      }
    }, { blocked, key });
    await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    return context;
  };
  async function fill(page) {
    for (const [name, value] of Object.entries(fields)) await page.locator("#" + name).fill(value);
    await page.locator("#save-config").click();
  }
  try {
    const owner = await context();
    const page = await owner.newPage();
    const second = await owner.newPage();
    await Promise.all([page.goto(url), second.goto(url)]);
    await page.getByText("このブラウザにGoogle接続設定がありません。", { exact: false }).waitFor();
    assert.ok(await page.locator("#connect").isDisabled());
    await fill(page);
    await page.getByText(/同じ値の読み戻しを確認/).waitFor();
    await second.getByText(/保存済みの設定を読み戻しました/).waitFor();
    await page.reload();
    await page.getByText(/保存済みの設定を読み戻しました/).waitFor({ state: "attached" });
    assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key), fields);
    await page.waitForFunction(() => !document.querySelector("#connect").disabled);

    const separate = await context(true);
    const isolated = await separate.newPage();
    await isolated.goto(url);
    await isolated.getByText("このブラウザにGoogle接続設定がありません。", { exact: false }).waitFor();
    await fill(isolated);
    await isolated.getByText(/保存・読み戻しに失敗/).waitFor();
    assert.ok(await isolated.locator("#connect").isDisabled());
    assert.equal(await isolated.locator("#pickerKey").inputValue(), fields.pickerKey);
    await isolated.locator("#session-config").click();
    await isolated.waitForFunction(() => !document.querySelector("#connect").disabled);
    assert.equal(await isolated.evaluate(key => localStorage.getItem(key), key), null);
    console.log(browserName + ": persisted settings, same-origin tab and reload, isolated browser, and write/read failure fallback passed");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
