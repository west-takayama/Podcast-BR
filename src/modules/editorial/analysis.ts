import type { Clip, EpisodeMeta, UploadedAudio } from "../../lib/gemini";
import type { EpisodeFacts } from "../../lib/prompt";
export { findClips, generateEpisodeCopy } from "../../lib/gemini";

export type EpisodeAnalysis = {
  audio?: UploadedAudio;
  facts: string[];
  /** 話題の流れと要約。A05-STUDIO-REFACTOR-01 より前の途中保存には無い。 */
  topics?: EpisodeFacts["topics"];
  summary?: string;
  /** 端末で検出した間の位置(秒)。チャプター時刻を寄せるのに使う。 */
  pauses?: number[];
  clips: Clip[];
  durationSec: number;
  copy?: Pick<EpisodeMeta, "titles" | "description"> & Partial<EpisodeMeta>;
};
