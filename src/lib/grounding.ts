// 生成した文章のうち、音声から確かめた事実に見当たらない表現を拾う。
//
// 創作を禁じても、AI は数字や引用をもっともらしく足すことがある。公開してから気づく
// のがいちばん困るので、機械で確かめられるものだけ端末側で突き合わせて「要確認」と出す。
// 通信はしない。見つからないことは誤りの証明ではないので、直しはせず知らせるだけ。

const plain = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s、。,.!?!?「」『』・…ー―-]/g, "");
const digits = (value: string) => value.normalize("NFKC").replace(/(\d),(?=\d{3})/g, "$1");

export function unverified(texts: string[], evidence: string[]): string[] {
  const known = plain(evidence.join("\n"));
  if (!known) return [];
  const numbers = new Set(digits(evidence.join("\n")).match(/\d+(?:\.\d+)?/g) ?? []);
  const found = new Set<string>();
  for (const text of texts) {
    // 数字。「3つの聴きどころ」のような1桁の数え方は、文章を整える中で普通に出るので見ない。
    for (const [token, value] of digits(text).matchAll(/(\d+(?:\.\d+)?)\s*(?:万|億|円|年|歳|代|分|時間|日|人|回|%|km|kg|cm|℃)?/g)) {
      if (value.replace(".", "").length >= 2 && !numbers.has(value)) found.add(token.trim());
    }
    // 発言の引用。短い語は強調にも使うので、文になっているものだけ見る。
    for (const [, quote] of text.matchAll(/[「『]([^」』]{8,})[」』]/g)) if (!known.includes(plain(quote))) found.add(`「${quote}」`);
    // 英字の固有名詞。
    for (const [word] of text.matchAll(/[A-Za-z][A-Za-z0-9&'-]{2,}/g)) if (!known.includes(plain(word))) found.add(word);
  }
  return [...found].slice(0, 8);
}
