import assert from "node:assert/strict";
import { postIssues, xWeight } from "../src/lib/postLimits";

const media = (title: string, body: string) => postIssues({ title, body }).map(issue => issue.media + (issue.blocked ? "" : "?"));
assert.deepEqual(media("短い題名", "本編はこちら。\n\n#ラジオ #会話"), []);
assert.deepEqual(media("あ".repeat(100), ""), []);
assert.deepEqual(media("あ".repeat(101), ""), ["YouTube"]);
assert.deepEqual(media("😀".repeat(100), ""), [], "絵文字を2字に数えない");
assert.deepEqual(media("A<B", ""), ["YouTube"]);
// 日本語は X だけ2倍に数える
assert.equal(xWeight("あ".repeat(140)), 280);
assert.deepEqual(media("題", "あ".repeat(140)), []);
assert.deepEqual(media("題", "あ".repeat(141)), ["X"]);
assert.equal(xWeight("abc あ https://example.com/とても長い"), 4 + 2 + 1 + 23);
assert.equal(xWeight("👨‍👩‍👧👍🏽❤️"), 6, "つながった絵文字は1つ");
assert.deepEqual(media("題", "a".repeat(501)), ["Threads", "X"]);
assert.deepEqual(media("題", "あ".repeat(1667)), ["YouTube", "Threads", "X"], "YouTube の説明はバイト数");
assert.deepEqual(media("題", "あ".repeat(2201)), ["YouTube", "Instagram", "TikTok", "Threads", "X"]);
assert.deepEqual(media("題", Array.from({ length: 6 }, (_, i) => "#t" + i).join(" ")), ["Instagram?"]);
assert.deepEqual(media("題", Array.from({ length: 31 }, (_, i) => "#t" + i).join(" ")), ["Instagram"]);
console.log("post limits: OK");
