import type { Clip } from "../../lib/gemini";
import { parseTimestamp } from "../../lib/timecode";
import { LEVEL_MS, voiceThreshold } from "../../lib/audio/speech";

/** 息継ぎより短いすき間は、言葉の途中とみなす。 */
const MIN_GAP_SEC = 0.2;
const MAX_CLIP_SEC = 60, MIN_CLIP_SEC = 5;

type Gap = { from: number; to: number };

/** 声が止んでいる区間(秒)。録音の頭と終わりも切れ目として扱う。 */
function gapsBetween(levels: Float32Array, threshold: number, fromSec: number, toSec: number): Gap[] {
  const frame = LEVEL_MS / 1000, gaps: Gap[] = [];
  const first = Math.max(0, Math.floor(fromSec / frame)), last = Math.min(levels.length, Math.ceil(toSec / frame));
  let quiet = -1;
  for (let i = first; i <= last; i++) {
    const silent = i < last && levels[i] <= threshold;
    if (silent && quiet < 0) quiet = i;
    if (!silent && quiet >= 0) {
      if ((i - quiet) * frame >= MIN_GAP_SEC || quiet === 0 || i === levels.length) gaps.push({ from: quiet * frame, to: i * frame });
      quiet = -1;
    }
  }
  return gaps;
}

/**
 * 切り抜きの始まりと終わりを、実際に声が切れている所へ寄せる。
 *
 * AI が返す時刻は秒までで、さらに少しずれる。そのまま切ると言葉の途中から始まったり、
 * オチの語尾が欠けたりする。端末で測った音量から近くの切れ目を探し、小さなずれだけ直す。
 * 近くに切れ目が無ければ動かさない(音楽が敷かれた録音など)。通信はしない。
 */
export function snapClips(clips: Clip[], levels: Float32Array | undefined, durationSec: number): Clip[] {
  if (!levels?.length) return clips;
  const threshold = voiceThreshold(levels);
  if (threshold === null) return clips;
  const round = (value: number) => Math.round(value * 100) / 100;
  return clips.map(clip => {
    const start = (parseTimestamp(clip.start) ?? NaN) / 1000, end = (parseTimestamp(clip.end) ?? NaN) / 1000;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return clip;
    // 長い間ほど、文の切れ目である見込みが高い
    const weight = (gap: Gap) => 0.8 * Math.min(gap.to - gap.from, 1);
    const best = (gaps: Gap[], miss: (gap: Gap) => number) => gaps.reduce<Gap | undefined>((found, gap) =>
      miss(gap) !== Infinity && (!found || miss(gap) - weight(gap) < miss(found) - weight(found)) ? gap : found, undefined);
    // AI の時刻は秒の端数が切り捨てられているので、始まりも終わりも少し後ろを中心に探す
    const head = best(gapsBetween(levels, threshold, start - 3, start + 4), gap => {
      // 黙っている所から始まるなら、次の声まで進める
      if (gap.from <= start && gap.to >= start) return gap.to - start <= 3 ? 0 : Infinity;
      return gap.to >= start - 1.5 && gap.to <= start + 2.2 ? Math.abs(gap.to - (start + 0.4)) : Infinity;
    });
    const tail = best(gapsBetween(levels, threshold, end - 2, end + 4), gap => {
      const miss = Math.abs(gap.from - (end + 0.5));
      return gap.from >= end - 1 && gap.from <= end + 2.5 ? miss : Infinity;
    });
    let from = head ? Math.max(0, head.to - Math.min(0.12, (head.to - head.from) / 2)) : start;
    let to = tail ? Math.min(durationSec || Infinity, tail.from + Math.min(0.3, (tail.to - tail.from) / 2)) : end;
    if (to - from > MAX_CLIP_SEC) to = end;
    if (to - from > MAX_CLIP_SEC || to - from < MIN_CLIP_SEC) { from = start; to = end; }
    const trim = { start: round(from - start), end: round(to - end) };
    return trim.start || trim.end ? { ...clip, trim } : clip;
  });
}
