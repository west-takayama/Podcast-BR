import { phrases } from "./captionPages";

/**
 * 日本語向けの折り返し。単語区切りが無いため文字単位で測って折る。
 * 行頭に句読点や閉じ括弧が来ないよう最低限の禁則処理を入れている。
 */
const NO_LINE_START = "、。，．・）」』】〉》〕｝!?！？ゝゞーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ";
const NO_LINE_END = "（「『【〈《〔｛";

/** 文節の途中で折らない折り返し。1文節が1行に入らないときだけ、文字単位で折る。 */
export function wrapPhrases(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const part of phrases(paragraph)) {
      if (ctx.measureText(line + part).width <= maxWidth) { line += part; continue; }
      if (line) lines.push(line);
      const folded = wrapJapanese(ctx, part, maxWidth);
      line = folded.pop() ?? "";
      lines.push(...folded);
    }
    if (line) lines.push(line);
  }
  return lines;
}

export function wrapJapanese(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const char of paragraph) {
      const candidate = line + char;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        // 行頭に置けない文字なら、直前の1文字を次の行へ送る
        if (NO_LINE_START.includes(char) && line.length > 1) {
          lines.push(line.slice(0, -1));
          line = line.slice(-1) + char;
        } else if (NO_LINE_END.includes(line.slice(-1)) && line.length > 1) {
          lines.push(line.slice(0, -1));
          line = line.slice(-1) + char;
        } else {
          lines.push(line);
          line = char;
        }
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}
