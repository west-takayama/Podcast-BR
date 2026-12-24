import assert from "node:assert/strict";
import { alignCues, detectActivity, displayCueAt, type CaptionCue } from "../src/lib/video/captionAlignment";
import { addSpeaker, displayCues, swapSpeakerNames, type Speaker } from "../src/lib/video/speakers";

const starts = [420, 2110, 3200, 4900, 7680, 9400, 10130, 13150];
const ends = [1030, 2770, 3790, 6500, 7990, 9880, 10990, 13810];
const texts = ["あの、本当ですか", "はい", "それでもこの話は終わりではありません", "聞き取れますか、すぐ次に移りましょう", "（笑い）", "そうですね", "そこが一番の違いです", "それではまた"];
const duration = 15000;
const rate = 16000;
const pcm = new Float32Array(duration * rate / 1000);
for (const [i, start] of starts.entries()) {
  for (let frame = start * rate / 1000; frame < ends[i] * rate / 1000; frame++) {
    pcm[frame] = Math.sin(2 * Math.PI * (180 + i * 40) * frame / rate) * 0.18;
  }
}
const activity = detectActivity([new Float32Array(pcm.length), pcm], rate);
assert.deepEqual(activity, starts.map((startMs, i) => ({startMs, endMs: ends[i]})));
const offsets = [
  { name: "constant", values: starts.map(() => 180) },
  { name: "per-utterance", values: [120, -90, 190, -100, 70, -150, 210, -100] },
  { name: "cumulative", values: [0, 30, 60, 90, 120, 150, 180, 210] },
];
for (const scenario of offsets) {
  const raw: CaptionCue[] = starts.map((start, i) => ({
    startMs: start + scenario.values[i], endMs: ends[i] + scenario.values[i],
    text: texts[i], speakerId: ["A","B","C"][i%3], needsReview: false, emphasis: [],
  }));
  const aligned = alignCues(raw, activity, duration);
  assert.deepEqual(aligned.map(cue => cue.startMs), starts);
  assert.deepEqual(aligned.map(cue => cue.endMs), ends);
}
const overlapping: CaptionCue[] = [
  { startMs: 100, endMs: 600, text: "あの", speakerId: "A", emphasis: ["あの", "存在しない語"], needsReview: false },
  { startMs: 400, endMs: 710, text: "はい", speakerId: "B", emphasis: [], needsReview: false },
  { startMs: null, endMs: null, text: "（聞き取り不明）", speakerId: "C", emphasis: [], needsReview: true },
];
const checked = alignCues(overlapping, [], 1000);
assert.deepEqual(checked.map(cue => [cue.startMs, cue.endMs, cue.needsReview]), [[100,600,true],[400,710,true],[null,null,true]]);
let people: Speaker[] = [];
for (const name of ["たそ","ゲスト","進行"]) {
  people = addSpeaker(people);
  people[people.length-1].name = name;
}
const mapping = { A: "person-1", B: "person-2", C: "person-3" };
const rendered = displayCues(checked, people, mapping, 1000);
assert.equal(displayCueAt(rendered, 0.5)?.speaker, "ゲスト");
assert.equal(displayCueAt(rendered, 0.71), undefined);
assert.deepEqual(rendered[0].emphasis, ["あの"]);
assert.equal(displayCues(checked, people, {}, 1000)[0].speaker, "A");
assert.equal(displayCues(checked, people, { A: "person-3" }, 1000)[0].speaker, "進行");
const swapped = displayCues(checked, swapSpeakerNames(people, "person-1", "person-2"), mapping, 1000);
assert.equal(swapped[0].speaker, "ゲスト");
assert.equal(swapped[0].speakerColor, rendered[0].speakerColor);
console.log("caption-alignment: OK");

const { archivedCaptionCues } = await import("../src/lib/video/archivedCaptions");
const { readEpisodeDraft, saveEpisodeDraft } = await import("../src/lib/video/episodeCaptionCache");
const transcript = [
  { time: "00:01.000", text: "冒頭", speaker: "A" },
  { time: "00:12.250", text: "区間内", speaker: "B" },
  { time: "00:15.000", text: "境界", speaker: "A" },
  { time: "00:40.000", text: "後半", speaker: "C" },
];
const archived = archivedCaptionCues(transcript, 12, 15, 40);
assert.deepEqual(archived?.cues.map(cue => [cue.startMs, cue.endMs, cue.speakerId, cue.needsReview]), [[250, null, "B", true]]);
assert.equal(archivedCaptionCues(transcript.slice(0, 2), 12, 25, 40), null, "truncated transcript must not replace short transcription");
assert.equal(archivedCaptionCues(transcript, 19, 24, 40), null, "no stored utterance in this range");
assert.deepEqual([archived!.fromSec, archived!.toSec], [10.75, 15.5], "前後を少し広く聴く");
saveEpisodeDraft("archived-test", "original", "[12,15]", archived!.cues);
assert.equal(readEpisodeDraft("archived-test", "original", "[12,15]"), archived!.cues);
assert.equal(readEpisodeDraft("other-episode", "original", "[12,15]"), undefined);
assert.equal(readEpisodeDraft("archived-test", "original", "[13,15]"), undefined);
console.log("archived captions and exact-range episode cache: OK");

assert.equal(readEpisodeDraft("archived-test", "replacement", "[12,15]"), undefined);

// 長い発言は、言葉を変えずに読みやすい長さへ分ける
const { PAGE_CHARS, pagesOf, phrases, splitText } = await import("../src/lib/video/captionPages");
const long = "正直に言うと、お金のことしか考えていなかったんです。次の日、いつもの電車に乗れなかったんですよ。駅のベンチに座って、二時間ぐらい空を見ていました。";
assert.equal(splitText(long).join(""), long);
assert.ok(splitText(long).every(part => part.length <= PAGE_CHARS && part.endsWith("。")));
const flat = "それでやっぱり仕事を続けるかどうかをずっと考えていたんだけど結局答えが出なくてそのまま三年たってしまったという感じですね";
assert.equal(splitText(flat).join(""), flat);
assert.ok(splitText(flat).every(part => part.length <= PAGE_CHARS), "句読点が無くても分ける");
assert.equal(phrases(long).join(""), long);
assert.deepEqual(splitText("短い発言です。"), ["短い発言です。"]);
const paged = pagesOf(long, 1000, 13000, [{ startMs: 4700, endMs: 5100 }, { startMs: 5300, endMs: 5330 }]);
assert.equal(paged[0].startMs, 1000);
assert.equal(paged[paged.length - 1].endMs, 13000);
assert.ok(paged.every((page, i) => page.endMs - page.startMs >= 700 && (!i || page.startMs === paged[i - 1].endMs)), "重ならず、すき間も空かない");
assert.equal(paged[1].startMs, 5100, "声の切れ目に合わせる");
assert.equal(pagesOf(long, 0, 1500).length, 1, "短すぎる時間には詰め込まない");
// 終わりの時刻が無い発言は、息継ぎでは消さず、声が止まるところまで出す
const open = (text: string, startMs: number): CaptionCue => ({ startMs, endMs: null, text, speakerId: "A", emphasis: [], needsReview: true });
const speech = [{ startMs: 1000, endMs: 4000 }, { startMs: 4300, endMs: 9000 }, { startMs: 10000, endMs: 10600 }];
const ended = alignCues([open(long, 1000), open("はい", 10000)], speech, 60_000);
assert.deepEqual(ended.map(cue => [cue.startMs, cue.endMs]), [[1000, 9000], [10000, 10600]]);
assert.deepEqual(ended[0].gaps, [{ startMs: 4000, endMs: 4300 }]);
const music = alignCues([open("はい", 1000)], [{ startMs: 1000, endMs: 30_000 }], 60_000);
assert.ok(music[0].endMs! <= 4000, "音楽が続いても、短い返事を出し続けない");
assert.equal(alignCues([open("はい", 1000)], [], 60_000)[0].endMs, 2200, "声の位置が分からなければ文字数から");
console.log("caption pages and open-ended speech: OK");

// 履歴の時刻は秒までで、少しずれている。区間の発言を順番どおりに、実際の声へ当てはめる
const { settleStarts, withinClip } = await import("../src/lib/video/captionStarts");
const spokenRuns = [[120, 700], [1100, 2900], [3300, 4900], [5500, 7100], [7500, 9300], [9900, 10500]].map(([startMs, endMs]) => ({ startMs, endMs }));
const rough = archivedCaptionCues([
  { time: "00:02", text: "前の話", speaker: "B" },
  { time: "00:10", text: "毎日、おなじベンチにすわっていました、しらないおじいさんと", speaker: "A" },
  { time: "00:15", text: "それはいいはなしですね、おくさんはなんていいましたか", speaker: "B" },
  { time: "00:19", text: "なにもいわない", speaker: "A" },
  { time: "00:40", text: "後の話", speaker: "B" },
], 10.4, 21.4, 60)!.cues;
assert.deepEqual(rough.map(cue => cue.startMs), [-400, 4600, 8600], "区間の少し手前の発言も候補に残す");
const settled = settleStarts(rough, spokenRuns, 11_000);
assert.deepEqual(settled.map(cue => cue.startMs), [120, 5500, 9900], "最初の一言が抜けず、声の始まりから出る");
assert.deepEqual(settled.map(cue => cue.text), rough.map(cue => cue.text), "言葉は変えない");
assert.ok(settled.every(cue => cue.needsReview && cue.coarse === undefined));
// 声の位置が分からない録音では、切り捨てられた端数の分だけ直す
assert.deepEqual(settleStarts(rough, [], 11_000).map(cue => cue.startMs), [100, 5100, 9100]);
const exact = archivedCaptionCues(transcript, 12, 15, 40)!.cues;
assert.deepEqual(settleStarts(exact, [], 3000).map(cue => cue.startMs), [250], "ミリ秒まである時刻は動かさない");
// 大半が区間の前に話し終わっている発言は出さない
const tail = settleStarts([{ ...rough[1], startMs: -1400, coarse: undefined, text: "みじかいはなし" }, { ...rough[1], startMs: 1100, coarse: undefined, text: "それでやめたんですよ" }], spokenRuns.slice(1, 2), 3000);
assert.deepEqual(tail.map(cue => cue.text), ["それでやめたんですよ"]);
// 1つの行が長く、切り抜きがその途中で始まって途中で終わる。区間の中で話す文だけを出す
const plan = archivedCaptionCues([
  { time: "00:20", text: "さいしょのはなしはこうでした。つぎのはなしがおもしろくて、みんなでわらったんです。さいごのはなしはまたこんど。", speaker: "A" },
  { time: "00:29", text: "後の話", speaker: "B" },
], 23.1, 26.5, 60)!;
assert.deepEqual([plan.fromSec, plan.toSec, plan.cues.length], [18.5, 29.5, 1], "行の始まりから次の行まで聴く");
const around = [[-2600, -400], [100, 1700], [1950, 3300], [3700, 5700]].map(([startMs, endMs]) => ({ startMs, endMs }));
const middle = settleStarts(plan.cues, around, 3400);
assert.deepEqual(middle.map(cue => [cue.startMs, cue.text]), [[100, "つぎのはなしがおもしろくて、みんなでわらったんです。"]]);
assert.deepEqual(alignCues(middle, withinClip(around, 3400), 3400).map(cue => [cue.startMs, cue.endMs]), [[100, 3300]]);
assert.match(settleStarts(plan.cues, [], 3400).map(cue => cue.text).join(), /^つぎのはなしがおもしろくて、/, "声の位置が分からなくても、時刻と文字数から見当をつける");
assert.equal(archivedCaptionCues([{ time: "00:20", text: "はい。", speaker: "A" }, { time: "00:50", text: "後の話", speaker: "B" }], 40, 45, 60), null, "とうに話し終わっている短い発言は使わない");
console.log("archived starts settle on the voice: OK");
