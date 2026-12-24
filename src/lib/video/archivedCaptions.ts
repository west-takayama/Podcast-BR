import type { TranscriptSegment } from "../gemini";
import { parseTimestamp } from "../timecode";
import type { CaptionCue } from "./captionAlignment";
import { spokenWeight } from "./captionPages";

/** 時刻が少しずれた行も、区間の中で始まったかもしれないとみなす範囲。 */
const LEAD_MS = 1500;
/** 区間の外をどこまで聴くか。長い回でも待たせない長さにする。 */
const LISTEN_MS = 40_000;

export interface ArchivedPlan {
  /** Clip clock. A row that begins before the clip has a negative start; `settleStarts` trims it. */
  cues: CaptionCue[];
  /** 行のどこからが区間に入るかを確かめるために、端末で聴く範囲(秒)。区間より広い。 */
  fromSec: number;
  toSec: number;
}

/** Move archived absolute starts into the clip clock. End times remain unverified. */
export function archivedCaptionCues(
  transcript: TranscriptSegment[] | null | undefined,
  startSec: number,
  endSec: number,
  sourceDuration: number,
): ArchivedPlan | null {
  if (!transcript?.length) return null;
  const start = Math.round(startSec * 1000);
  const end = Math.round(endSec * 1000);
  const total = sourceDuration * 1000;
  const rows = transcript.flatMap(segment => {
    const at = parseTimestamp(segment.time);
    return at !== null && typeof segment.text === "string" && segment.text.trim() ? [{ ...segment, at }] : [];
  }).sort((a, b) => a.at - b.at);
  // Full transcription can be truncated. Only reuse ranges bounded by the available
  // transcript, with a short allowance for opening silence or the final utterance.
  if (!rows.length || rows[0].at > start + 3000 || rows[rows.length - 1].at < Math.min(end, total) - 3000) return null;
  /** ゆっくり話しても、ここまでには話し終わっている。 */
  const spokenBy = (row: { at: number; text: string }) => row.at + 2000 + spokenWeight(row.text) * 260;
  const after = rows.findIndex(row => row.at >= end), until = after < 0 ? rows.length : after;
  let first = rows.findIndex(row => row.at >= start - LEAD_MS);
  if (first < 0) first = rows.length;
  // 1つ前の行が長ければ、区間はその途中から始まっている
  const before = rows[first - 1];
  if (before && before.at >= start - LISTEN_MS && spokenBy(before) > start) first--;
  const inside = rows.slice(first, until);
  if (!inside.length) return null;
  const last = inside[inside.length - 1];
  return {
    fromSec: Math.max(0, Math.min(start, inside[0].at - LEAD_MS)) / 1000,
    toSec: Math.min(Math.max(end, Math.min(rows[until] ? rows[until].at + 500 : Infinity, spokenBy(last), end + LISTEN_MS)), Math.max(end, total)) / 1000,
    cues: inside.map(row => ({
      startMs: row.at - start,
      endMs: null,
      ...(/[.．]\d/.test(row.time) ? {} : { coarse: true }),
      text: row.text,
      speakerId: row.speaker?.trim() || "不明",
      emphasis: row.emphasis ?? [],
      needsReview: true,
    })),
  };
}
