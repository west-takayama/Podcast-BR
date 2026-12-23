// 投稿前の品質検査。媒体が断る内容を、送る前に理由つきで止める。
// 数値の出典は docs/sns-engine.md「媒体ごとの条件」。
import { networkLabels } from "../../src/modules/publisher/engineContract";
import type { Copy, Job, Network, Route } from "./types";

const MB = 1024 * 1024;
export const isImage = (mime: string) => mime.startsWith("image/");
export const isVideo = (mime: string) => mime === "video/mp4";
/** 実際に投稿欄へ入る文字列。 */
export const postText = (copy: Pick<Copy, "text" | "hashtags">) => [copy.text.trim(), copy.hashtags.join(" ")].filter(Boolean).join("\n\n");

export function utf8Length(value: string) {
  let bytes = 0;
  for (const char of value) { const code = char.codePointAt(0)!; bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4; }
  return bytes;
}
/** X の数え方。日本語は2、URLは長さに関わらず23。 */
export function xLength(value: string) {
  let total = 0;
  const rest = value.replace(/https?:\/\/\S+/g, () => { total += 23; return ""; });
  for (const char of rest) {
    const code = char.codePointAt(0)!;
    total += code <= 4351 || (code >= 8192 && code <= 8205) || (code >= 8208 && code <= 8223) || (code >= 8242 && code <= 8247) ? 1 : 2;
  }
  return total;
}
/** Threads は絵文字を UTF-8 のバイト数で数える。 */
export function threadsLength(value: string) {
  let total = 0;
  for (const char of value) total += char.codePointAt(0)! > 0xffff ? 4 : 1;
  return total;
}

function textProblem(network: Network, value: string): string | null {
  switch (network) {
    case "x": { const n = xLength(value); return n > 280 ? `本文が長すぎます(${n}/280。日本語は1文字を2と数えます)。` : null; }
    case "threads": {
      const n = threadsLength(value);
      if (n > 500) return `本文が長すぎます(${n}/500)。`;
      return new Set(value.match(/https?:\/\/\S+/g) ?? []).size > 5 ? "リンクは5件までです。" : null;
    }
    case "youtube": { const n = utf8Length(value); return n > 5000 ? `説明文が長すぎます(${n}/5000バイト)。` : null; }
    default: {
      if ([...value].length > 2200) return `本文が長すぎます(${[...value].length}/2200)。`;
      return network === "instagram" && (value.match(/[#＃][^\s#＃]+/g) ?? []).length > 30 ? "ハッシュタグは30個までです。" : null;
    }
  }
}

/**
 * 短い媒体(X・Threads)向けの文面。元の文を途中で切らず、**丸ごと入る組み合わせ**を
 * 長い順に選ぶ。どれも入らなければそのまま返し、検査で止める。
 */
export function composeCopy(network: Network, base: Copy): Copy {
  if (network !== "x" && network !== "threads") return base;
  const options = [base, { ...base, hashtags: base.hashtags.slice(0, 1) }, { ...base, hashtags: [] },
    { ...base, text: base.title }, { ...base, text: base.title, hashtags: [] }];
  return options.find(copy => postText(copy) && !textProblem(network, postText(copy))) ?? base;
}

function imageProblems(job: Job, route: Route | undefined): string[] {
  const { width, height, bytes, mime } = job.media!;
  if (job.network === "youtube") return ["YouTubeに静止画は投稿できません。"];
  if (job.network === "tiktok") return ["TikTokへの静止画投稿には対応していません。"];
  const problems: string[] = [];
  if (!["image/jpeg", "image/png"].includes(mime)) problems.push("画像はJPEGかPNGにしてください。");
  if (bytes > 8 * MB) problems.push("画像は8MB以下にしてください。");
  if (!width || !height) problems.push("画像の寸法を確認できません。");
  else if (job.network === "instagram" && route === "meta" && (width / height < 0.8 || width / height > 1.91)) {
    problems.push(`Instagram公式APIは縦横比4:5〜1.91:1だけを受け付けます(この画像は${width}×${height})。4:5に整えた版が必要です。`);
  }
  return problems;
}
function videoProblems(job: Job): string[] {
  const { width, height, durationMs, bytes } = job.media!;
  const problems: string[] = [];
  if (!width || !height || !durationMs) return ["動画の長さ・寸法を確認できません(Driveの処理待ちの可能性)。"];
  if (durationMs < 3000 || durationMs > 180_000) problems.push("ショート動画は3秒〜3分にしてください。");
  if (width > height) problems.push("縦型または正方形の動画にしてください。");
  if (bytes > 50 * MB) problems.push("自動投稿できる動画は50MBまでです(Apps Scriptの送信上限)。");
  return problems;
}

/** 送れない理由。空なら検査に通っている。 */
export function inspect(job: Job, route: Route | undefined): string[] {
  const { network, copy, media, review } = job;
  const problems: string[] = [];
  if (media) {
    if (!/^[0-9a-f]{64}$/.test(media.sha256) || !media.bytes) problems.push("素材のSHA-256・サイズを確認できません。");
    problems.push(...(isImage(media.mime) ? imageProblems(job, route) : isVideo(media.mime) ? videoProblems(job) : ["素材はMP4・JPEG・PNGにしてください。"]));
  } else if (network !== "x" && network !== "threads") problems.push(`${networkLabels[network]}には画像か動画が必要です。`);
  const body = postText(copy);
  if (!body && !media) problems.push("本文がありません。");
  const long = textProblem(network, body);
  if (long) problems.push(long);
  if (network === "youtube") {
    if (!copy.title.trim() || [...copy.title].length > 100 || /[<>]/.test(copy.title + body)) problems.push("YouTubeのタイトルは1〜100文字、< > は使えません。");
    if (review.madeForKids === null) problems.push("子ども向けかどうかが未確認です。");
  }
  if (review.rights !== "confirmed") problems.push("第三者の権利が未確認です。");
  if (review.ai === null) problems.push("生成AI表示の要否が未確認です。");
  else if (review.ai === "caption" && !/AI/i.test(body)) problems.push("本文にAI利用の明示がありません。");
  else if (review.ai === "platform" && route && route !== "youtube" && route !== "manual") problems.push("この経路では媒体の生成AI表示を付けられません。手動投稿にするか、本文で明示してください。");
  return problems;
}
