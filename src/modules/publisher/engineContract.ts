// クラウド投稿エンジン(engine/)と STUDIO が共有する取り決め。
//
// エンジンは Google Apps Script で動き、STUDIO を閉じていても働く。両者は
// 通信せず、Drive に置いた JSON だけでやり取りする:
//   状態 (engine-status.json)  エンジン → STUDIO。読むだけ
//   操作 (command-*.json)      STUDIO → エンジン。停止・承認・取消など
//   投稿セット (*.post.json)   制作室・STUDIO → エンジン
//
// Apps Script には URL も crypto も無いので、ここではブラウザの機能を使わない。

export const networks = ["instagram", "tiktok", "youtube", "x", "threads"] as const;
export type Network = typeof networks[number];
export const networkLabels: Record<Network, string> = {
  instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube", x: "X", threads: "Threads",
};

export const seriesNames = ["manga", "short", "image", "text"] as const;
export type Series = typeof seriesNames[number];
export const seriesLabels: Record<Series, string> = { manga: "漫画", short: "ショート動画", image: "画像", text: "文章" };

/** manual: 人が投稿する。approval: 承認したものだけ送る。auto: 検査に通れば送る。 */
export const modes = ["manual", "approval", "auto"] as const;
export type Mode = typeof modes[number];
export const modeLabels: Record<Mode, string> = { manual: "手動", approval: "承認制", auto: "完全自動" };

export const routes = ["metricool", "youtube", "meta", "manual"] as const;
export type Route = typeof routes[number];
export const routeLabels: Record<Route, string> = {
  metricool: "Metricool(A04経由)", youtube: "YouTube公式API", meta: "Meta公式API", manual: "手動投稿",
};

export const jobStates = ["held", "approval", "ready", "sending", "handoff", "processing", "scheduled", "published", "failed", "unknown", "cancelled"] as const;
export type JobState = typeof jobStates[number];
export const jobLabels: Record<JobState, string> = {
  held: "保留", approval: "承認待ち", ready: "送信待ち", sending: "送信中", handoff: "依頼済み・結果待ち", processing: "媒体で処理中",
  scheduled: "予約済み", published: "公開済み", failed: "失敗", unknown: "結果不明・照合中", cancelled: "取消済み",
};
/** この状態の間は、同じ素材を同じ投稿先へ二度と作らない。 */
export const isActive = (state: JobState) => state !== "failed" && state !== "cancelled";

/** 投稿前に人が確かめる項目。null は未確認で、未確認のまま送ることはない。 */
export type Review = {
  rights: "confirmed" | null;
  /** none: 不要。caption: 本文で明示。platform: 媒体の生成AI表示が必要。 */
  ai: "none" | "caption" | "platform" | null;
  madeForKids: boolean | null;
};
export const emptyReview: Review = { rights: null, ai: null, madeForKids: null };

export type Copy = { title: string; text: string; hashtags: string[]; visibility: "public" | "private" };

export const postSchema = "bridge-radio.post.v1";
export type PostInstruction = {
  schema: typeof postSchema;
  /** 制作物ごとの一意なID。差し替えても同じ作品なら変えない。 */
  postId: string;
  series: Series;
  number?: number;
  title: string;
  text: string;
  hashtags: string[];
  /** 文章だけの投稿では null。 */
  media: { filename: string; sha256: string; mimeType: string; width?: number; height?: number; durationMs?: number; alt?: string } | null;
  /** 投稿先ごとの上書き。書かれた投稿先だけに投稿する。 */
  targets: Partial<Record<Network, { text?: string; title?: string; hashtags?: string[]; at?: string }>>;
  review?: Partial<Review>;
};

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
const hex64 = /^[0-9a-f]{64}$/;
export const postIdPattern = /^[A-Za-z0-9_-]{3,80}$/;
/** 日本時間の「YYYY-MM-DDTHH:MM」。 */
export const jstPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const tags = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 30 && value.every(tag => text(tag, 100));
const has = <T>(list: readonly T[], value: unknown): value is T => list.includes(value as T);

/** 形が違うものは直さずに断る。推測で補うと、違う内容を投稿しかねない。 */
export function parsePost(value: unknown): PostInstruction {
  const v = value as PostInstruction | null;
  const fail = (reason: string): never => { throw new Error(`投稿指示JSON: ${reason}`); };
  if (!v || typeof v !== "object" || v.schema !== postSchema) return fail(`schema が ${postSchema} ではありません。`);
  if (typeof v.postId !== "string" || !postIdPattern.test(v.postId)) fail("postId は英数字・-・_ の3〜80文字にしてください。");
  if (!has(seriesNames, v.series)) fail("series を確認してください。");
  if (v.number !== undefined && (!Number.isSafeInteger(v.number) || v.number < 0)) fail("number は0以上の整数にしてください。");
  if (!text(v.title, 200) || !text(v.text, 10_000) || !tags(v.hashtags)) fail("title・text・hashtags を確認してください。");
  if (v.media !== null) {
    if (!v.media || !text(v.media.filename, 300) || !v.media.filename || !hex64.test(v.media.sha256 ?? "") || !text(v.media.mimeType, 100)) {
      fail("media の filename・sha256・mimeType を確認してください。");
    }
  } else if (v.series !== "text") fail("素材のない投稿は series を text にしてください。");
  const targets = Object.entries(v.targets ?? {});
  if (!targets.length || targets.some(([network]) => !has(networks, network))) fail("targets に投稿先を指定してください。");
  for (const [, target] of targets) {
    if (!target || typeof target !== "object" || (target.text !== undefined && !text(target.text, 10_000)) ||
      (target.title !== undefined && !text(target.title, 200)) || (target.hashtags !== undefined && !tags(target.hashtags)) ||
      (target.at !== undefined && (typeof target.at !== "string" || !jstPattern.test(target.at)))) fail("targets の内容を確認してください。");
  }
  return v;
}

export const commandSchema = "bridge-radio.engine.command.v1";
/** 古い操作ファイルが後から効くのを防ぐ。 */
export const COMMAND_TTL_MS = 24 * 3_600_000;
export type CommandBody =
  | { type: "pause"; withdraw: boolean; reason: string }
  | { type: "resume" }
  | { type: "approve"; jobId: string; fingerprint: string }
  | { type: "cancel"; jobId: string }
  | { type: "retry"; jobId: string }
  | { type: "reschedule"; jobId: string; at: string }
  | { type: "review"; postId: string; review: Review }
  | { type: "mode"; series: Series; mode: Mode }
  | { type: "record"; jobId: string; outcome: "scheduled" | "published" | "failed" | "cancelled"; evidence: string }
  | { type: "quota"; month: string; count: number }
  /** STUDIO など、エンジンの外で投稿したことを知らせて二重投稿を防ぐ。 */
  | { type: "claim"; network: Network; sha256: string; at: string; note: string };
export type Command = CommandBody & { schema: typeof commandSchema; id: string; issuedAt: string; env: Env };
export type Env = "sim" | "live";

export function parseCommand(value: unknown): Command {
  const v = value as (Record<string, unknown> & Command) | null;
  const id = (key: string) => typeof v?.[key] === "string" && /^[\w-]{1,100}$/.test(v[key] as string);
  const ok = !!v && v.schema === commandSchema && id("id") && (v.env === "sim" || v.env === "live") && Number.isFinite(Date.parse(v.issuedAt)) && (() => {
    switch (v.type) {
      case "pause": return typeof v.withdraw === "boolean" && text(v.reason, 300);
      case "resume": return true;
      case "approve": return id("jobId") && hex64.test(v.fingerprint);
      case "cancel": case "retry": return id("jobId");
      case "reschedule": return id("jobId") && jstPattern.test(v.at);
      case "review": return id("postId") && !!v.review && (v.review.rights === "confirmed" || v.review.rights === null) &&
        ["none", "caption", "platform", null].includes(v.review.ai) && [true, false, null].includes(v.review.madeForKids);
      case "mode": return has(seriesNames, v.series) && has(modes, v.mode);
      case "record": return id("jobId") && ["scheduled", "published", "failed", "cancelled"].includes(v.outcome) && text(v.evidence, 300) && !!v.evidence.trim();
      case "quota": return /^\d{4}-\d{2}$/.test(v.month) && Number.isSafeInteger(v.count) && v.count >= 0 && v.count <= 1000;
      case "claim": return has(networks, v.network) && hex64.test(v.sha256) && jstPattern.test(v.at) && text(v.note, 300);
      default: return false;
    }
  })();
  if (!ok) throw new Error("操作ファイルの形式を確認してください。");
  return v!;
}

export const statusSchema = "bridge-radio.engine.status.v1";
export type StatusJob = {
  id: string; postId: string; series: Series; title: string; network: Network; route?: Route; state: JobState;
  at: string; sha256: string | null; fingerprint: string; reasons: string[]; text: string; mediaName?: string;
  review: Review; approvedBy?: string; externalId?: string; url?: string; updatedAt: string;
  metrics?: { at: string; views?: number; likes?: number; comments?: number; shares?: number };
};
export type EngineStatus = {
  schema: typeof statusSchema;
  generatedAt: string;
  env: Env;
  live: Network[];
  paused: { at: string; reason: string } | null;
  modes: Record<Series, Mode>;
  folders: { commands: string; intake: string };
  stock: { series: Series; network: Network; waiting: number; reserved: number; lastAt: string | null; days: number }[];
  quota: { month: string; used: number; limit: number }[];
  attention: string[];
  rejected: { name: string; reason: string }[];
  jobs: StatusJob[];
  /** bridge-radio.analytics.v1 の行。STUDIO の経営分析へそのまま取り込める。 */
  analytics: unknown[];
  tickMs: number;
};

export function parseStatus(value: unknown): EngineStatus {
  const v = value as EngineStatus | null;
  if (!v || v.schema !== statusSchema || !Number.isFinite(Date.parse(v.generatedAt)) || (v.env !== "sim" && v.env !== "live") ||
    ![v.live, v.stock, v.quota, v.attention, v.rejected, v.jobs, v.analytics].every(Array.isArray) ||
    typeof v.folders?.commands !== "string" || typeof v.folders.intake !== "string" || !v.modes) {
    throw new Error("投稿エンジンの状態ファイル(engine-status.json)を選んでください。");
  }
  return v;
}
/** これより古い状態は、エンジンが止まっている疑いがある。 */
export const STATUS_STALE_MS = 60 * 60_000;

/** STUDIO が端末に残す、状態の控え。 */
export type EngineCache = { env: Env; generatedAt: string; commands: string; jobs: { network: Network; sha256: string | null; state: JobState; at: string }[] };
/** エンジンが同じ動画・画像を持っていれば、STUDIO からの手渡しを止める。模擬の記録は数えない。 */
export function engineHolds(cache: EngineCache | undefined, network: Network, sha256: string) {
  return cache?.env === "live" && cache.jobs.some(job => job.network === network && job.sha256 === sha256 && isActive(job.state));
}
