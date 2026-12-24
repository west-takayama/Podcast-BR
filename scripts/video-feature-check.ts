import assert from "node:assert/strict";
import { newFeature, parentOf, qualityClips } from "../src/modules/video/feature";

const fallback = { start: "00:00", end: "00:30", hook: "未評価", why: "旧候補" };
const scores = { interest: 24, insight: 22, hook: 15, empathy: 14, completeness: 14 };
assert.deepEqual(qualityClips([fallback, { ...fallback, scores, needsReview: true }]), []);
assert.equal(qualityClips([{ ...fallback, scores }]).length, 1);

// 本編の情報は任意。半端な入力を投稿文や管理JSONへ入れない。
const row = newFeature("episode-42");
assert.equal(parentOf(undefined), undefined);
assert.equal(parentOf(row), undefined);
assert.equal(parentOf({ ...row, number: "42" }), undefined);
assert.equal(parentOf({ ...row, title: "本編" }), undefined);
assert.equal(parentOf({ ...row, number: "第42回", title: "本編" }), undefined);
assert.deepEqual(parentOf({ ...row, number: "42", title: "本編" }), { episodeId: "episode-42", number: "42", title: "本編" });
console.log("OK quality selection and optional parent");
