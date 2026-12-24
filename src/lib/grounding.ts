// 生成した文章のうち、音声から確かめた事実に見当たらない表現を拾う。
//
// 創作を禁じても、AI は数字や引用をもっともらしく足すことがある。公開してから気づく
// のがいちばん困るので、機械で確かめられるものだけ端末側で突き合わせて「要確認」と出す。
// 通信はしない。見つからないことは誤りの証明ではないので、直しはせず知らせるだけ。

const plain = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s、。,.!?!?「」『』・…ー―-]/g, "");
const digits = (value: string) => value.normalize("NFKC").replace(/(\d),(?=\d{3})/g, "$1");

const numeral = /(\d+(?:\.\d+)?|[〇一二三四五六七八九十]+(?=[万億円年歳代]))\s*(万|億|円|年|歳|代|分|時間|日|人|回|%|km|kg|cm|℃)?/g;
const kanji = "〇一二三四五六七八九";
/** 漢数字を算用数字にする。「三十八」「二〇二六」まで。 */
function arabic(value: string): string {
  if (/\d/.test(value)) return value;
  const [tens, ones] = value.split("十");
  const plainDigits = (run: string) => [...run].map(digit => kanji.indexOf(digit)).join("");
  return ones === undefined ? plainDigits(tens) : String(Number(plainDigits(tens) || 1) * 10 + Number(plainDigits(ones)));
}

export function unverified(texts: string[], evidence: string[]): string[] {
  const known = plain(evidence.join("\n"));
  if (!known) return [];
  const said = [...digits(evidence.join("\n")).matchAll(numeral)].map(([, value, unit = ""]) => ({ value: arabic(value), unit }));
  const found = new Set<string>();
  for (const text of texts) {
    // 数字。「3つの聴きどころ」「二人で」のような1桁の数え方は、文章を整える中で普通に出るので見ない。
    // 1桁でも、金額・年数・年齢・量は話の中身なので見る。「この一年」のような1は除く。
    for (const [token, written, unit = ""] of digits(text).matchAll(numeral)) {
      const value = arabic(written), long = value.replace(".", "").length >= 2;
      if (!long && (value === "1" || !/^(?:[万億円年歳%℃]|km|kg|cm)$/.test(unit))) continue;
      // 1桁の数はほかの数とも重なりやすいので、単位まで同じときだけ確認できたとみなす
      if (!said.some(number => number.value === value && (long || number.unit === unit))) found.add(token.trim());
    }
    // 発言の引用。短い語は強調にも使うので、文になっているものだけ見る。
    for (const [, quote] of text.matchAll(/[「『]([^」』]{8,})[」』]/g)) if (!known.includes(plain(quote))) found.add(`「${quote}」`);
    // 英字の固有名詞。
    for (const [word] of text.matchAll(/[A-Za-z][A-Za-z0-9&'-]{2,}/g)) if (!known.includes(plain(word))) found.add(word);
  }
  return [...found].slice(0, 8);
}
