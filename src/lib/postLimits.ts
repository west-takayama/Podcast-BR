/** 投稿先の上限。長すぎる文は投稿の画面で断られるので、保存や納品の前に知らせる。 */
export type PostIssue = { media: string; text: string; /** 上限を超えていて、そのままでは投稿できない */ blocked: boolean };

const chars = (text: string) => [...text].length;
const LINK = /https?:\/\/\S+/g, EMOJI = /\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*/gu;

/** X の数え方。日本語と絵文字は2、英数字は1、URL は長さによらず23。 */
export function xWeight(text: string): number {
  let sum = (text.match(LINK)?.length ?? 0) * 23;
  const rest = text.replace(LINK, "").replace(EMOJI, () => { sum += 2; return ""; });
  for (const char of rest) {
    const code = char.codePointAt(0)!;
    sum += code <= 0x10ff || (code >= 0x2000 && code <= 0x200d) || (code >= 0x2010 && code <= 0x201f) || (code >= 0x2032 && code <= 0x2037) ? 1 : 2;
  }
  return sum;
}

/** body は本文とハッシュタグをつないだ、実際に貼り付ける文。 */
export function postIssues({ title, body }: { title: string; body: string }): PostIssue[] {
  const issues: PostIssue[] = [];
  const over = (media: string, what: string, value: number, limit: number, unit = "字") => {
    if (value > limit) issues.push({ media, text: `${what}が${(value - limit).toLocaleString("en-US")}${unit}長い（${value.toLocaleString("en-US")}/${limit.toLocaleString("en-US")}）`, blocked: true });
  };
  over("YouTube", "題名", chars(title), 100);
  over("YouTube", "説明", new TextEncoder().encode(body).length, 5000, "バイト");
  if (/[<>]/.test(title + body)) issues.push({ media: "YouTube", text: "題名と説明に < > は使えない", blocked: true });
  over("Instagram", "本文", chars(body), 2200);
  over("TikTok", "本文", body.length, 2200);
  over("Threads", "本文", chars(body), 500);
  const weight = xWeight(body);
  if (weight > 280) issues.push({ media: "X", text: `本文が日本語で約${Math.ceil((weight - 280) / 2)}字長い（${weight}/280）`, blocked: true });
  const tags = body.match(/[#＃][^\s#＃]+/g)?.length ?? 0;
  over("Instagram", "ハッシュタグ", tags, 30, "個");
  // 5個への引き下げは報道で確認しただけなので、断定しない
  if (tags > 5 && tags <= 30) issues.push({ media: "Instagram", text: `ハッシュタグが${tags}個（5個までに変わったとの報道あり）`, blocked: false });
  return issues;
}
