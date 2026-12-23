import type { TranscriptSegment } from "../../lib/gemini";
import { parseTimestamp } from "../../lib/timecode";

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

const fields = Object.keys(musicFields) as (keyof typeof musicFields)[];
const titleLimit = 180;
const fieldLimit = 5000;

export function musicResponseSchema(sentCount: number) {
  return {
    type: "object",
    properties: {
      titles: { type: "array", minItems: 3, maxItems: 3, items: { type: "string" } },
      ...Object.fromEntries(fields.map(key => [key, { type: "string" }])),
      evidenceIds: { type: "array", minItems: 1, maxItems: Math.min(4, sentCount),
        items: { type: "integer", minimum: 1, maximum: sentCount } },
    },
    required: ["titles", ...fields, "evidenceIds"],
    additionalProperties: false,
  };
}

export function decodeMusicResponse(text: string, finishReason: string): unknown {
  if (finishReason === "MAX_TOKENS") throw new Error("楽曲案の出力が上限で中断されました（MUSIC_TRUNCATED）。");
  if (finishReason === "SAFETY" || finishReason === "PROHIBITED_CONTENT") throw new Error("Geminiの安全フィルタが楽曲案の出力を中断しました（MUSIC_SAFETY）。");
  if (finishReason && finishReason !== "STOP") throw new Error("Geminiが楽曲案の出力を中断しました（MUSIC_INTERRUPTED）。");
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Geminiから楽曲案の本文が返りませんでした（MUSIC_EMPTY）。");
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed);
  try { return JSON.parse(fenced?.[1] ?? trimmed); }
  catch { throw new Error("楽曲案のJSONを読み取れませんでした（MUSIC_JSON）。"); }
}

export function parseMusicDraft(raw: unknown, segments: readonly TranscriptSegment[]): MusicDraft {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("楽曲案がJSONオブジェクトではありません（MUSIC_JSON_OBJECT）。");
  }
  const value = raw as Record<string, unknown>;
  const text = (input: unknown, max: number, label: string) => {
    if (typeof input !== "string" || !input.trim()) throw new Error(`${label}が空欄か文字列ではありません（MUSIC_FIELD）。`);
    if (input.trim().length > max) throw new Error(`${label}が文字数上限を超えました（MUSIC_FIELD_LENGTH）。`);
    return input.trim();
  };
  if (!Array.isArray(value.titles) || value.titles.length !== 3) {
    throw new Error("楽曲タイトルが3案ありません（MUSIC_TITLE_COUNT）。");
  }
  const titles = value.titles.map(title => text(title, titleLimit, "楽曲タイトル"));
  if (new Set(titles).size !== 3) throw new Error("楽曲タイトルが重複しています（MUSIC_TITLE_DUPLICATE）。");
  const copy = {} as Record<keyof typeof musicFields, string>;
  for (const key of fields) copy[key] = text(value[key], fieldLimit, musicFields[key]);

  if (!Array.isArray(value.evidenceIds) || !value.evidenceIds.length || value.evidenceIds.length > 4) {
    throw new Error("会話の参照番号が1〜4件必要です（MUSIC_REFERENCE_COUNT）。");
  }
  const ids = value.evidenceIds.map((id: unknown) => {
    const normalized = typeof id === "string" && /^[0-9]+$/.test(id.trim()) ? Number(id) : id;
    if (typeof normalized !== "number" || !Number.isSafeInteger(normalized) || normalized < 1 || normalized > segments.length) {
      throw new Error(`会話の参照番号が送信した範囲（1〜${segments.length}）と一致しません（MUSIC_REFERENCE_RANGE）。`);
    }
    return normalized;
  });
  const evidence = [...new Set(ids)].map(id => {
    const { time, text } = segments[id - 1];
    return { time, text };
  });
  return { ...copy, titles, evidence, evidenceNote: evidence.map(item => `[${item.time}] ${item.text}`).join("\n\n") };
}
