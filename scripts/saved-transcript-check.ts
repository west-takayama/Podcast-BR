import assert from "node:assert/strict";
import { findSavedTranscript, parseSavedTranscript } from "../src/lib/savedTranscript";
import { musicTranscript } from "../src/modules/music/music";

const guid = "12345678-1234-1234-1234-123456789abc";
const other = "12345678-1234-1234-1234-123456789abd";
const body = `エピソードID: ${guid}
タイトル: 合成エピソード #104
配信日: 2026-11-25T00:00:00+09:00
P17 DriveファイルID: synthetic
未校正／話者識別なし／引用・切り抜き・公開利用は原音確認必須

[00:00:03.120 - 00:00:04.000] 合成テキスト。
[00:40:36.110 - 00:40:37.550] 合成テキスト末尾。
`;
const segments = parseSavedTranscript(body.replace(/\n/g, "\r\n"), guid, 2440);
assert.equal(segments[0].time, "00:00:03.120");
assert.equal(segments[0].speaker, "");
assert.deepEqual(musicTranscript(segments, 2440).segments, segments);
assert.throws(() => parseSavedTranscript(body, other, 2440), /GUID/);
assert.throws(() => parseSavedTranscript(body.replace(/^\[00:40.*$/m, ""), guid, 2440), /全文/);
assert.throws(() => parseSavedTranscript(body.replace("00:40:37.550", "00:41:37.550"), guid, 2440), /時間軸/);
assert.throws(() => parseSavedTranscript(body.replace("00:40:37.550", "00:40:67.550"), guid, 2440), /時間軸/);
assert.throws(() => parseSavedTranscript(body + "時刻なし", guid, 2440), /時刻付き/);

const signal = new AbortController().signal;
const file = { id: "synthetic-file", name: `${guid}.txt`, mimeType: "text/plain", size: "465" };
const calls: URL[] = [];
let candidateFiles = [file];
try {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      calls.push(url);
      assert.equal(url.hostname, "www.googleapis.com");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer synthetic");
      if (url.searchParams.get("alt") === "media") return new Response(body);
      if (url.pathname.endsWith("/synthetic-file")) return Response.json(file);
      assert.match(url.searchParams.get("q") ?? "", new RegExp(`name = '${guid}\\.txt'`));
      return Response.json({ files: candidateFiles });
    };
    assert.equal(await findSavedTranscript(guid, "synthetic", signal), body);
    assert.equal(await findSavedTranscript(guid, "synthetic", signal, file.id), body);
    candidateFiles = [];
    assert.equal(await findSavedTranscript(guid, "synthetic", signal), undefined);
    candidateFiles = [file, { ...file, id: "duplicate" }];
    await assert.rejects(findSavedTranscript(guid, "synthetic", signal), /複数/);
    assert.equal(calls.length, 6);
  } finally { globalThis.fetch = original; }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
console.log("Saved transcript GUID, time coverage, Drive lookup and MUSIC STUDIO input checked");
