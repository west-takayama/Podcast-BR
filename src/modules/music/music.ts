import type { TranscriptSegment } from "../../lib/gemini";
import { parseTimestamp } from "../../lib/id3";

export const musicFields = {
  concept: "楽曲コンセプト",
  stylePrompt: "Suno向け英語 Style Prompt",
  keywords: "歌詞生成用キーワード",
  theme: "歌詞のテーマ",
  lyricsInstructions: "歌詞生成指示文（Sunoで歌詞を生成する場合）",
  lyrics: "完成歌詞（日本語）",
  background: "制作背景",
  rightsReview: "権利・個人情報の確認事項",
} as const;

export type MusicSettings = {
  genre: string; direction: string; theme: string;
  genres?: string[]; customGenre?: string; customDirection?: string;
  mood?: string; customMood?: string; requests?: string;
};
export type MusicDraft = {
  titles: string[];
  evidenceNote: string;
  evidence: { time: string; text: string }[];
} & Record<keyof typeof musicFields, string>;
export type SavedMusic = { id?: string; revision: string; settings: MusicSettings; draft: MusicDraft };

export const musicId = (music: SavedMusic) => music.id ?? music.revision;

export function musicPromptSettings(settings: MusicSettings) {
  const genres = [...new Set([...(settings.genres ?? []), settings.genre, settings.customGenre ?? ""].map(value => value.trim()).filter(Boolean))];
  const combined = (...values: (string | undefined)[]) => values.map(value => value?.trim()).filter(Boolean).join("／") || "AIにお任せ";
  return {
    genres: genres.length ? genres : ["AIにお任せ"],
    direction: combined(settings.direction, settings.customDirection),
    mood: combined(settings.mood, settings.customMood),
    theme: combined(settings.theme),
    requests: combined(settings.requests),
  };
}

const transcriptBudget = 24_000;

export function musicTranscript(segments: readonly TranscriptSegment[], durationSec: number) {
  const valid = segments.filter(segment => {
    if (typeof segment?.text !== "string" || !segment.text.trim() || typeof segment.time !== "string") return false;
    const ms = parseTimestamp(segment.time);
    return ms !== null && (!Number.isFinite(durationSec) || durationSec <= 0 || ms <= durationSec * 1000);
  });
  const candidates = valid.filter(segment => JSON.stringify(segment.text).length <= transcriptBudget / 2);
  const total = candidates.reduce((size, item) => size + JSON.stringify(item.text).length + 32, 0);
  const stride = Math.max(1, Math.ceil(total / transcriptBudget));
  const selected: typeof valid = [];
  let remaining = transcriptBudget;
  for (let i = 0; i < candidates.length; i += stride) {
    const cost = JSON.stringify(candidates[i].text).length + 32;
    if (cost > remaining) continue;
    remaining -= cost;
    selected.push(candidates[i]);
  }
  return { segments: selected, total: valid.length };
}

export function parseMusicDraft(raw: unknown, segments: readonly TranscriptSegment[]): MusicDraft {
  const value = raw as Record<string, unknown> | null;
  const invalid = () => new Error("楽曲案の項目または会話の参照番号を確認できません。もう一度生成してください。");
  const text = (input: unknown, max: number) => {
    if (typeof input !== "string" || !input.trim() || input.length > max) throw invalid();
    return input.trim();
  };
  if (!value || !Array.isArray(value.titles) || value.titles.length !== 3 ||
      !Array.isArray(value.evidenceIds) || value.evidenceIds.length < 1 || value.evidenceIds.length > 4) throw invalid();
  const titles = value.titles.map(title => text(title, 180));
  if (new Set(titles).size !== 3) throw invalid();
  const copy = {} as Record<keyof typeof musicFields, string>;
  for (const key of Object.keys(musicFields) as (keyof typeof musicFields)[]) copy[key] = text(value[key], 5000);
  const evidence = [...new Set(value.evidenceIds)].map(id => {
    if (!Number.isInteger(id) || id < 1 || id > segments.length) throw invalid();
    const { time, text } = segments[id - 1];
    return { time, text };
  });
  return { ...copy, titles, evidence, evidenceNote: evidence.map(item => `[${item.time}] ${item.text}`).join("\n\n") };
}
