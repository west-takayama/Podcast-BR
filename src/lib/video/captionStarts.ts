import type { CaptionCue, SpeechSpan } from "./captionAlignment";
import { spokenWeight } from "./captionPages";

/** 秒までの時刻は端数が切り捨てられているので、真ん中を見当にする。 */
export const COARSE_MS = 500;
/** 区間の手前にある発言を、区間の中で始まったかもしれないとみなす範囲。 */
export const LEAD_MS = 1500;
const REACH_MS = 1800, NO_EDGE = 1.5, SKIP = 0.35, MAX_SKIP = 4;

type Spot = { at: number; voiced: number; quiet: number; cost: number; from?: Spot };

/**
 * 履歴の文字起こしから作る字幕の始まりを、実際の声の始まりへ合わせる。
 *
 * 保存済みの時刻は秒までのことがあり、少しずれてもいる。1件ずつ近くの声へ寄せると
 * 隣の発言や息継ぎの声を取り違えるので、区間の発言を「、」「。」で区切った全部を順番どおりに
 * 当てはめ、時刻の近さ・間の位置・文字数と話している長さの合い方が最もよい並びを選ぶ。
 * 言葉は変えず、通信もしない。声の位置が分からない音声では、時刻の見当だけを直す。
 */
export function settleStarts(input: CaptionCue[], activity: SpeechSpan[], durationMs: number): CaptionCue[] {
  const cues = input.filter(cue => cue.startMs !== null).sort((a, b) => a.startMs! - b.startMs!);
  if (!cues.length) return input;
  const guessOf = (cue: CaptionCue) => cue.startMs! + (cue.coarse ? COARSE_MS : 0);
  const place = (starts: number[], pace: number) => cues.flatMap((cue, i) => {
    // 多くが区間の前に話し終わっている発言は出さない
    if (starts[i] < 0 && -starts[i] > Math.max(1, spokenWeight(cue.text)) * pace * 0.35) return [];
    const startMs = Math.max(0, Math.round(starts[i]));
    return startMs < durationMs ? [{ ...cue, startMs, coarse: undefined }] : [];
  });
  if (!activity.length) return place(cues.map(guessOf), 140);

  const units = cues.flatMap((cue, i) => (cue.text.match(/[^、，。！？!?\n]+[、，。！？!?\n]*/g) ?? [cue.text])
    .map((text, j) => ({ cue: j ? -1 : i, weight: Math.max(1.5, spokenWeight(text.replace(/[、，。！？!?\n]/g, ""))) })));
  const total = activity.reduce((sum, run) => sum + run.endMs - run.startMs, 0);
  // 話す速さは回によって違うので、この区間の声の長さから求める
  const pace = Math.min(210, Math.max(90, total / units.reduce((sum, unit) => sum + unit.weight, 0)));

  // 声の始まりごとに、それまでに話していた長さと、それまでの間の合計を控える
  let voiced = 0, quiet = 0;
  const long = (gap: number) => Math.min(1, Math.max(0, gap - 80) / 400);
  const edges = activity.map((run, i) => {
    const gap = long(i ? run.startMs - activity[i - 1].endMs : Math.max(run.startMs, 300));
    quiet += gap;
    const edge = { at: run.startMs, voiced, quiet, gap };
    voiced += run.endMs - run.startMs;
    return edge;
  });
  const plain = (at: number): Spot => {
    if (at <= 0) return { at, voiced: at, quiet: 0, cost: 0 }; // 区間の前は聴いていないので、ずっと話していたとみなす
    let sum = 0, gaps = 0;
    activity.forEach((run, i) => { if (run.startMs < at) { sum += Math.min(run.endMs, at) - run.startMs; gaps = edges[i].quiet; } });
    return { at, voiced: sum, quiet: gaps, cost: 0 };
  };
  const spots: Spot[][] = units.map(unit => {
    const guess = unit.cue < 0 ? null : guessOf(cues[unit.cue]);
    if (guess === null) return edges.map(edge => ({ ...edge, cost: 0 }));
    const near = (at: number) => Math.abs(at - guess) / 1000 * 0.8;
    const list: Spot[] = edges.filter(edge => Math.abs(edge.at - guess) <= REACH_MS).map(edge => ({ ...edge, cost: near(edge.at) }));
    list.push({ ...plain(guess), cost: NO_EDGE });
    // 区間に入る前から話していた場合
    if (guess < REACH_MS) for (let at = -150; at >= guess - REACH_MS; at -= 300) list.push({ ...plain(at), cost: near(at) });
    return list;
  });
  // 区切りから区切りまでに、文字数に見合うだけ話しているか。途中に説明のつかない間があるほど合わない
  const misfit = (length: number, weight: number) => Math.min(3, 2.5 * Math.abs(length - weight * pace) / (weight * pace + 400));
  for (let i = 0; i < units.length; i++) for (const spot of spots[i]) {
    let best = i ? Infinity : 0, weight = 0;
    for (let k = i - 1; k >= Math.max(0, i - 1 - MAX_SKIP); k--) {
      weight += units[k].weight;
      const skipped = i - 1 - k;
      for (const before of spots[k]) {
        if (before.at >= spot.at) continue;
        const gap = Math.max(0, spot.quiet - before.quiet - long(400));
        const cost = before.cost + misfit(spot.voiced - before.voiced, weight) + skipped * SKIP + gap * 0.5;
        if (cost < best) { best = cost; spot.from = before; }
      }
      if (units[k].cue >= 0) break; // 発言の始まりは飛ばさない
    }
    spot.cost += best;
  }
  // 最後の発言は区間の外まで続くことがあるので、残りの声が多すぎるときだけ合わないとみなす
  let best = Infinity, weight = 0, end: Spot | undefined;
  for (let k = units.length - 1; k >= 0; k--) {
    weight += units[k].weight;
    for (const spot of spots[k]) {
      const rest = total - spot.voiced;
      const cost = spot.cost + (rest > weight * pace ? misfit(rest, weight) : 0) + (units.length - 1 - k) * SKIP * 0.5;
      if (cost < best) { best = cost; end = spot; }
    }
    if (units[k].cue >= 0) break;
  }
  if (!end) return input; // 順番どおりに並べられない
  const owner = new Map<Spot, number>();
  spots.forEach((list, i) => { if (units[i].cue >= 0) for (const spot of list) owner.set(spot, units[i].cue); });
  const starts: number[] = [];
  for (let spot: Spot | undefined = end; spot; spot = spot.from) { const cue = owner.get(spot); if (cue !== undefined) starts[cue] = spot.at; }
  return place(starts, pace);
}
