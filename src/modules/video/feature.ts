import type { Clip } from "../../lib/gemini";

/** 端末に保存済みの行。selected・approval・handoff などは旧版(YouTube本編)の記録で、読み書きのときも残す。 */
export type Feature = {
  episodeId: string;
  selected: boolean;
  title: string;
  number: string;
  plannedAt: string;
  approval?: { digest: string; at: number; file?: string; sourceRevision?: string };
  handoff?: "pending" | "unknown" | "scheduled" | "published";
  youtubeId?: string;
  linkedPublication?: true;
  publishedAt?: number;
  relatedShorts?: string[];
};
export type ShortParent = { episodeId: string; title: string; number: string };
export const newFeature = (episodeId: string): Feature => ({ episodeId, selected: false, title: "", number: "", plannedAt: "" });
export function qualityClips(clips: Clip[]) {
  return clips.filter(({ scores, needsReview }) => scores && !needsReview && scores.completeness >= 10 &&
    scores.interest + scores.insight + scores.hook + scores.empathy + scores.completeness >= 75);
}

/** 回番号と本編タイトルがそろっているときだけ、ショートに本編を結びつける。 */
export function parentOf(row: Feature | undefined): ShortParent | undefined {
  return row && /^[0-9]{1,6}$/.test(row.number) && row.title.trim() ? { episodeId: row.episodeId, title: row.title, number: row.number } : undefined;
}

/** "第N回" keeps the episode number from being read as a hashtag on SNS (A00-DEC-20261213-03). */
export const parentEnding = (parent: Pick<ShortParent, "number" | "title">) => `本編 第${parent.number}回「${parent.title}」`;
/** The form used before A05-SHORT-R2. Kept only to recognise already saved drafts. */
export const legacyParentEnding = (parent: Pick<ShortParent, "number" | "title">) => `本編 #${parent.number}「${parent.title}」`;

export function withParentTitle(description: string, parent?: ShortParent) {
  if (!parent) return description;
  // Saved drafts that already carry the old form are left as written, not rewritten or doubled.
  if (description.includes(parentEnding(parent)) || description.includes(legacyParentEnding(parent))) return description;
  return [description.trim(), parentEnding(parent)].filter(Boolean).join("\n\n");
}
