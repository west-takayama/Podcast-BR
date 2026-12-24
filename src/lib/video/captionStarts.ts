import type { CaptionCue, SpeechSpan } from "./captionAlignment";
import { spokenWeight } from "./captionPages";

/** 秒までの時刻は端数が切り捨てられているので、真ん中を見当にする。 */
const COARSE_MS = 500;
const REACH_MS = 1800, NO_EDGE = 1.5, SKIP = 0.9, MAX_SKIP = 4;

type Spot = { at: number; voiced: number; quiet: number; cost: number; unit: number; from?: Spot };

/** 聴いた範囲のうち、区間の中の声だけにする。 */
export const withinClip = (activity: SpeechSpan[], durationMs: number): SpeechSpan[] => activity
  .filter(run => run.endMs > 0 && run.startMs < durationMs)
  .map(run => ({ startMs: Math.max(0, run.startMs), endMs: Math.min(durationMs, run.endMs) }));

/**
 * 履歴の文字起こしから作る字幕の始まりを、実際の声の始まりへ合わせ、区間の外で話す言葉を除く。
 *
 * 保存済みの時刻は秒までのことがあり、少しずれてもいる。1件ずつ近くの声へ寄せると
 * 隣の発言や息継ぎの声を取り違えるので、発言を「、」「。」で区切った全部を順番どおりに
 * 当てはめ、時刻の近さ・間の位置・文字数と話している長さの合い方が最もよい並びを選ぶ。
 * 1件が長いと、区間はその途中で始まり、途中で終わる。どの句が区間に入るかも、この並びで決まる。
 * 言葉は書き換えず、通信もしない。
 *
 * @param activity 区間の頭を0とした声の位置。前後に広く聴いた分は、負の時刻と durationMs より後に入る。
 */
export function settleStarts(input: CaptionCue[], activity: SpeechSpan[], durationMs: number): CaptionCue[] {
  const cues = input.filter(cue => cue.startMs !== null).sort((a, b) => a.startMs! - b.startMs!);
  if (!cues.length) return input;
  const guesses = cues.map(cue => cue.startMs! + (cue.coarse ? COARSE_MS : 0));
  const units = cues.flatMap((cue, row) => (cue.text.match(/[^、，。！？!?\n]+[、，。！？!?\n]*/g) ?? [cue.text])
    .map((text, j) => ({ row, head: !j, text, weight: Math.max(1.5, spokenWeight(text.replace(/[、，。！？!?\n]/g, ""))) })));

  /** 句の始まりが決まったあと、区間の中で話している句だけを残す。 */
  const trim = (starts: number[], pace: number) => cues.flatMap((cue, row) => {
    const own = units.flatMap((unit, i) => unit.row === row ? [{ ...unit, at: starts[i], length: Math.min(unit.weight * pace * 1.3, (starts[i + 1] ?? Infinity) - starts[i]) }] : []);
    // 前半を聞き逃す句と、始まってすぐ切れる句は出さない
    const kept = own.filter(unit => unit.at >= -0.35 * unit.length - 60 && unit.at < durationMs - Math.min(400, unit.length * 0.5));
    if (!kept.length) return [];
    const text = kept.length === own.length ? cue.text : kept.map(unit => unit.text).join("").trim();
    return [{ ...cue, text, startMs: Math.max(0, Math.round(kept[0].at)), coarse: undefined, emphasis: cue.emphasis.filter(word => text.includes(word)) }];
  });
  /** 声の位置が使えないときは、次の発言までの長さと文字数から見当をつける。 */
  const byClock = () => {
    const starts: number[] = [];
    cues.forEach((_, row) => {
      const own = units.filter(unit => unit.row === row), sum = own.reduce((all, unit) => all + unit.weight, 0);
      const pace = Math.min(150, Math.max(1, (guesses[row + 1] ?? Infinity) - guesses[row]) / sum);
      own.reduce((at, unit) => { starts.push(at); return at + unit.weight * pace; }, guesses[row]);
    });
    return trim(starts, 150);
  };
  if (!activity.length) return byClock();

  const total = activity.reduce((sum, run) => sum + run.endMs - run.startMs, 0);
  // 話す速さは回によって違うので、聴いた範囲の声の長さから求める
  const pace = Math.min(210, Math.max(90, total / units.reduce((sum, unit) => sum + unit.weight, 0)));

  // 声の始まりごとに、それまでに話していた長さと、それまでの間の合計を控える
  let voiced = 0, quiet = 0;
  const long = (gap: number) => Math.min(1, Math.max(0, gap - 80) / 400);
  const edges = activity.map((run, i) => {
    const gap = i ? long(run.startMs - activity[i - 1].endMs) : 1;
    quiet += gap;
    const edge = { at: run.startMs, voiced, quiet, gap };
    voiced += run.endMs - run.startMs;
    return edge;
  });
  const between = (at: number) => {
    let sum = 0, gaps = 0;
    activity.forEach((run, i) => { if (run.startMs < at) { sum += Math.min(run.endMs, at) - run.startMs; gaps = edges[i].quiet; } });
    return { at, voiced: sum, quiet: gaps };
  };
  const spots: Spot[][] = units.map(({ row, head }, unit) => {
    const guess = guesses[row];
    if (!head) return edges.filter(edge => edge.at > guess - REACH_MS && edge.at < (guesses[row + 1] ?? Infinity) + REACH_MS).map(edge => ({ ...edge, cost: 0, unit }));
    return [...edges.filter(edge => Math.abs(edge.at - guess) <= REACH_MS).map(edge => ({ ...edge, cost: Math.abs(edge.at - guess) / 1000 * 0.8, unit })),
      { ...between(guess), cost: NO_EDGE, unit }];
  });
  // 区切りから区切りまでに、文字数に見合うだけ話しているか。途中に説明のつかない間があるほど合わない
  const misfit = (length: number, weight: number) => Math.min(3, 2.5 * Math.abs(length - weight * pace) / (weight * pace + 400));
  for (let i = 0; i < units.length; i++) for (const spot of spots[i]) {
    let best = i ? Infinity : 0, weight = 0;
    for (let k = i - 1; k >= Math.max(0, i - 1 - MAX_SKIP); k--) {
      weight += units[k].weight;
      const skipped = i - 1 - k, far = spot.at - weight * pace * 3 - 6000;
      for (const before of spots[k]) {
        if (before.at >= spot.at || before.at < far) continue;
        const gap = Math.max(0, spot.quiet - before.quiet - long(400));
        const cost = before.cost + misfit(spot.voiced - before.voiced, weight) + skipped * SKIP + gap * 0.5;
        if (cost < best) { best = cost; spot.from = before; }
      }
      if (units[k].head) break; // 発言の始まりは飛ばさない
    }
    spot.cost += best;
  }
  // 最後の発言は聴いた範囲の外まで続くことがある。声が残っているのに当てはめない句だけを数える
  let best = Infinity, weight = 0, end: Spot | undefined;
  for (let k = units.length - 1; k >= 0; k--) {
    weight += units[k].weight;
    for (const spot of spots[k]) {
      const rest = total - spot.voiced;
      let heard = 0;
      for (let j = k, sum = 0; j < units.length - 1 && (sum += units[j].weight) * pace < rest; j++) heard++;
      const cost = spot.cost + (rest > weight * pace ? misfit(rest, weight) : 0) + heard * SKIP;
      if (cost < best) { best = cost; end = spot; }
    }
    if (units[k].head) break;
  }
  if (!end) return byClock(); // 順番どおりに並べられない
  const placed: Spot[] = [];
  for (let spot: Spot | undefined = end; spot; spot = spot.from) placed.unshift(spot);
  // 声の切れ目に当てはまらなかった句は、前後の句の間を文字数で分ける
  const starts: number[] = [];
  placed.forEach((spot, i) => {
    const next = placed[i + 1], run = units.slice(spot.unit, next?.unit);
    const sum = run.reduce((all, unit) => all + unit.weight, 0), length = next ? next.at - spot.at : sum * pace;
    run.reduce((at, unit) => { starts.push(at); return at + length * unit.weight / sum; }, spot.at);
  });
  return trim(starts, pace);
}
