// 過去の回から作る道筋。手元の音声と保存済みの文字起こしを使い、余計な送信をしない。
const assert = require("node:assert/strict");
const { mockGemini, nav, openStudio, pick, run, phone, scores } = require("./studio");

const clips = [
  { start: "00:00", end: "00:05", hook: "冒頭の候補", scores, why: "確認用", socialPost: "最初の投稿", hashtags: ["#冒頭"] },
  { start: "00:05", end: "00:10", hook: "二番目の候補", scores, why: "確認用", socialPost: "二番目の投稿です。".repeat(20), hashtags: ["#二番目"] },
];
// 1行の中で4つの文を話している録音。声の切れ目があるので、どの文が区間に入るかを端末で聴き分けられる
const spoken = [[0.1, 2.4], [2.8, 4.7], [5.2, 7.0], [7.4, 9.6], [10.2, 13], [13.4, 17]];
const recording = () => {
  const rate = 16000, wav = Buffer.alloc(44 + rate * 18 * 2);
  wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (const [from, to] of spoken) for (let i = Math.round(from * rate); i < to * rate; i++) wav.writeInt16LE(Math.round(Math.sin(i * 0.08) * 9000), 44 + i * 2);
  return { name: "speechlike.wav", mimeType: "audio/wav", buffer: wav };
};
const longRow = "はじめのはなしは、えきのまえでした。それからみんなでわらいました。つぎのひもいってみました。そのひとはまいにちいるそうです。";
run(async (browser, port) => {
  const ctx = await browser.newContext(phone);
  const log = await mockGemini(ctx, {
    analysis: { clips, episodeFacts: ["テスト用の事実"], topics: [], summary: "" },
    transcript: { segments: [{ time: "00:00", speaker: "A", text: "履歴の字幕その一" }, { time: "00:05", speaker: "B", text: "履歴の字幕その二" }, { time: "00:10", speaker: "A", text: "続きです" }] },
  });
  const { page, errors } = await openStudio(ctx, port);
  await pick(page, recording());
  await page.getByRole("button", { name: "文字起こしを作る" }).click();
  await page.getByText(/3件の発言/).waitFor();
  assert.deepEqual([log.uploads.length, log.generations.map(g => g.kind).join()], [1, "analysis,copy,transcript"]);
  await page.reload();

  const all = page.getByRole("button", { name: "推奨ショート動画をまとめて生成" });
  const open = async title => { await nav(page, "履歴"); await page.locator(".history-main").filter({ hasText: title }).click(); await all.waitFor(); };
  const checkExports = async () => {
    await page.getByRole("heading", { name: /書き出した動画\(2本\)/ }).waitFor({ timeout: 90000 });
    assert.deepEqual(await page.locator(".clip-result h3:visible").allTextContents(), ["冒頭の候補", "二番目の候補"]);
    // 投稿先の上限を超える文は、保存する前に分かる
    const notes = await page.locator(".post-issues:visible").allTextContents();
    assert.equal(notes.length, 1);
    assert.match(notes[0], /このままでは投稿できない.*X: 本文が日本語で約\d+字長い/);
    await page.getByText("Googleドライブへ保存", { exact: true }).click();
    await page.getByRole("button", { name: "設定でGoogle Drive連携を開く" }).click();
    await page.getByRole("heading", { name: "Google Drive連携" }).waitFor();
    await page.getByRole("button", { name: "保存して閉じる" }).click();
    assert.equal(await page.locator(".clip-result a[download]:visible").count(), 2, "a visit to settings keeps the finished videos");
  };
  await open("録音は準備で決まる");
  await page.getByRole("button", { name: /先に字幕を作って確認/ }).click();
  assert.equal(await page.getByRole("textbox", { name: "字幕 1", exact: true }).inputValue(), "履歴の字幕その一");
  // 本物の文字起こしの時刻は秒までで、声の始まりより少し早い。それでも最初の一言から字幕が付く
  await page.locator("button[aria-pressed]:visible").filter({ hasText: "二番目の候補" }).click();
  await page.getByRole("button", { name: /先に字幕を作って確認/ }).click();
  const second = page.getByRole("textbox", { name: "字幕 1", exact: true });
  await second.waitFor();
  assert.equal(await second.inputValue(), "履歴の字幕その二");
  await page.locator("button[aria-pressed]:visible").filter({ hasText: "冒頭の候補" }).click();
  await page.getByRole("button", { name: "Aを新しい出演者に割り当て" }).click();
  await page.getByRole("textbox", { name: "出演者 1 の名前" }).fill("主宰者");
  await all.click(); // 回番号を入れなくても作れる
  await checkExports();
  assert.equal(log.count(), 4, "saved audio and transcript need no request at all");

  // 候補を持たない古い回は、送信済みの音声から候補だけ作る
  await page.evaluate(async longRow => {
    const db = await new Promise(resolve => { const r = indexedDB.open("podcast-br"); r.onsuccess = () => resolve(r.result); });
    const [row] = await new Promise(resolve => { const r = db.transaction("episodes").objectStore("episodes").getAll(); r.onsuccess = () => resolve(r.result); });
    const tx = db.transaction("episodes", "readwrite");
    tx.objectStore("episodes").put({ ...row, id: "archived-without-clips", chosenTitle: "候補のない回", meta: { ...row.meta, clips: undefined },
      transcriptRevision: "long-row", transcript: [{ time: "00:00", speaker: "A", text: longRow }, { time: "00:10", speaker: "B", text: "続きです" }] });
    await new Promise(resolve => { tx.oncomplete = resolve; }); db.close();
  }, longRow);
  await page.reload();
  await nav(page, "履歴");
  await page.locator(".history-main").filter({ hasText: "候補のない回" }).click();
  await page.getByRole("button", { name: "この素材から候補を作る" }).click();
  await all.waitFor();
  assert.deepEqual([log.uploads.length, log.of("analysis").length], [1, 2]);
  assert.ok(!log.of("analysis")[1].text.includes("episodeFacts"), "an archived episode asks for clips only");
  // 1行が2本のショートにまたがる。それぞれの動画には、その中で話す文だけが付く
  for (const [title, text] of [["冒頭の候補", "はじめのはなしは、えきのまえでした。それからみんなでわらいました。"], ["二番目の候補", "つぎのひもいってみました。そのひとはまいにちいるそうです。"]]) {
    await page.locator("button[aria-pressed]:visible").filter({ hasText: title }).click();
    await page.getByRole("button", { name: /先に字幕を作って確認/ }).click();
    const first = page.getByRole("textbox", { name: "字幕 1", exact: true });
    await first.waitFor();
    assert.equal(await first.inputValue(), text);
  }
  assert.equal(log.of("captions").length, 0, "a long archived row needs no transcription request");
  await all.click();
  await checkExports();
  assert.deepEqual(errors, []);
  console.log("OK: 履歴から作る(保存済みの音声・文字起こし・候補の復旧、余計な送信なし)");
});
