/**
 * 長い発言を、読みやすい長さの字幕に分ける。
 *
 * Gemini には「要約せず、話者が変わるところで分ける」とだけ頼んでいるので、
 * 一人で長く話すと1件が100字を超える。1枚に載せると文字が縮んで読めない。
 * 頼み直すと通信が増えるので、端末側で文の切れ目から分ける。言葉は一字も変えない。
 */
import type { SpeechSpan } from "./captionAlignment";

/** 1枚の上限。縦型で3行までに収まる。 */
export const PAGE_CHARS = 34;
const MIN_CHARS = 5, MIN_PAGE_MS = 700, SNAP_MS = 900;

type WordSegmenter = { segment(text: string): Iterable<{ segment: string }> };
/** 古い iPhone(14.0 以前)には無い。その場合は文字単位で折り、句読点だけで分ける。 */
const Segmenter = (globalThis.Intl as unknown as { Segmenter?: new (locale: string, options: { granularity: "word" }) => WordSegmenter } | undefined)?.Segmenter;
const segmenter = Segmenter ? new Segmenter("ja", { granularity: "word" }) : null;
const SMALL = /^[ぁ-んー、。，．・！？!?）」』】〉》〕｝…〜~]+$/, OPEN = /[（「『【〈《〔｛]$/;

/** 文節に近いまとまり。「会社を」「辞めようか」のように、助詞や句読点は前の語に付ける。 */
export function phrases(text: string): string[] {
  if (!segmenter) return text.match(/[^。！？!?、，\n]+[。！？!?、，\n」』）]*|./gs) ?? [];
  const out: string[] = [];
  for (const { segment } of segmenter.segment(text)) {
    const last = out[out.length - 1];
    if (last !== undefined && (OPEN.test(last) || (SMALL.test(segment) && !/[\s、。！？!?]$/.test(last)) || /^[、。，．！？!?）」』】〉》〕｝ー…]/.test(segment))) out[out.length - 1] += segment;
    else out.push(segment);
  }
  return out;
}

/** 読むのにかかる長さの目安。漢字と数字はかなより長く、句読点には間が入る。 */
export function spokenWeight(text: string): number {
  let sum = 0;
  for (const c of text) sum += /[。！？!?]/.test(c) ? 3 : /[、，]/.test(c) ? 2 : /[ゃゅょぁぃぅぇぉャュョァィゥェォ\s「」『』（）]/.test(c) ? 0 : /[ぁ-んァ-ヶー]/.test(c) ? 1 : /[a-z]/i.test(c) ? 0.6 : 1.8;
  return sum;
}

/** 分ける位置。文の終わりを優先し、次に読点、どちらも無ければ文節。 */
function cutPoint(text: string): number | null {
  let at = 0, best: number | null = null, bestCost = Infinity;
  for (const part of phrases(text)) {
    at += part.length;
    if (at < MIN_CHARS || text.length - at < MIN_CHARS) continue;
    const end = text.slice(0, at);
    const cost = Math.abs(at - text.length / 2) / text.length + (/[。！？!?\n]$/.test(end) ? 0 : /[、，\s]$/.test(end) ? 0.12 : 0.45);
    if (cost < bestCost) { bestCost = cost; best = at; }
  }
  return best;
}

export function splitText(text: string): string[] {
  if (text.length <= PAGE_CHARS) return [text];
  const cut = cutPoint(text);
  return cut === null ? [text] : [...splitText(text.slice(0, cut)), ...splitText(text.slice(cut))];
}

export interface Page { text: string; startMs: number; endMs: number }

/**
 * 1件を何枚かに分け、時刻を割り当てる。
 * 読む長さに比例した位置を見当にして、近くに声の切れ目があればそこへ合わせる。
 */
export function pagesOf(text: string, startMs: number, endMs: number, gaps: SpeechSpan[] = []): Page[] {
  const parts = splitText(text);
  if (parts.length < 2 || endMs - startMs < MIN_PAGE_MS * parts.length) return [{ text, startMs, endMs }];
  const inside = gaps.filter(gap => gap.startMs > startMs && gap.endMs < endMs);
  const pages: Page[] = [];
  let from = startMs, rest = parts.reduce((sum, part) => sum + spokenWeight(part), 0);
  parts.forEach((part, i) => {
    const left = parts.length - 1 - i;
    if (!left) { pages.push({ text: part.trim(), startMs: from, endMs }); return; }
    const weight = spokenWeight(part), guess = from + (endMs - from) * weight / rest;
    const earliest = from + MIN_PAGE_MS, latest = endMs - left * MIN_PAGE_MS;
    // 文や読点の切れ目では、長い間ほど本物らしい
    const near = /[。！？!?、，\n]$/.test(part.trim()) ? inside.filter(gap => gap.endMs >= earliest && gap.endMs <= latest && Math.abs(gap.endMs - guess) <= SNAP_MS)
      .sort((a, b) => score(a, guess) - score(b, guess))[0] : undefined;
    const next = Math.round(near ? near.endMs : Math.min(latest, Math.max(earliest, guess)));
    pages.push({ text: part.trim(), startMs: from, endMs: next });
    from = next;
    rest -= weight;
  });
  return pages;
}
const score = (gap: SpeechSpan, guess: number) => Math.abs(gap.endMs - guess) - Math.min(600, gap.endMs - gap.startMs) * 1.2;
