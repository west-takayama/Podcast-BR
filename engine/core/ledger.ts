// 投稿台帳。投稿状態はフォルダの位置ではなく、必ずここで判断する。
import { emptyReview, isActive, jobLabels, networkLabels, type Command } from "../../src/modules/publisher/engineContract";
import { postText } from "./checks";
import { fromJst } from "./schedule";
import type { Config, Env, Item, Job, JobState, Ledger, Ports, Review } from "./types";

export const emptyLedger = (env: Env, engineId: string): Ledger => ({
  schema: "bridge-radio.engine.ledger.v1", env, engineId, rev: 0, jobs: {}, past: [], reviews: {},
  // 最初は何も自動で出ない。CEOが承認制・完全自動へ切り替える。
  modes: { manga: "approval", short: "approval", image: "approval", text: "approval" },
  paused: null, commands: {}, quotaExtra: {}, receipts: {}, alerted: "",
});

const allowed: Record<JobState, JobState[]> = {
  held: ["approval", "ready", "cancelled"],
  approval: ["held", "ready", "cancelled"],
  ready: ["held", "approval", "sending", "cancelled"],
  sending: ["handoff", "processing", "scheduled", "published", "failed", "unknown", "ready", "cancelled"],
  handoff: ["processing", "scheduled", "published", "failed", "unknown", "cancelled"],
  processing: ["scheduled", "published", "failed", "unknown", "ready", "cancelled"],
  scheduled: ["processing", "published", "failed", "unknown", "cancelled"],
  unknown: ["processing", "scheduled", "published", "failed", "ready", "cancelled"],
  failed: ["held"],
  published: [], cancelled: [],
};
export function move(job: Job, to: JobState, now: number, note: string) {
  if (job.state === to) return;
  if (!allowed[job.state].includes(to)) throw new Error(`${jobLabels[job.state]}から${jobLabels[to]}へは進めません。`);
  job.state = to;
  job.history = [...job.history.slice(-29), { at: now, state: to, note: note.slice(0, 300) }];
}

/** まだ外へ何も出していない状態。内容・時刻を変えてよいのはこの間だけ。 */
export const isOpen = (job: Job) => job.state === "held" || job.state === "approval" || job.state === "ready";

/** 承認はこの値に結びつく。素材・文面・日時・公開範囲・確認事項のどれが変わっても別の値になる。 */
export const fingerprint = (ports: Ports, job: Job) => ports.sha256(JSON.stringify([
  job.network, job.media?.sha256 ?? null, job.copy.title, job.copy.text, job.copy.hashtags, job.copy.visibility, job.at,
  job.review.rights, job.review.ai, job.review.madeForKids,
]));

/** 既存 PUBLISHER の idempotencyKey と同じ作り方なので、両方の記録を突き合わせられる。 */
export const contentKey = (ports: Ports, config: Config, item: Pick<Item, "network" | "media" | "copy">) => ports.sha256(JSON.stringify([
  config.brandId, item.network, item.media?.sha256 ?? "text:" + ports.sha256(postText(item.copy)),
]));

/** エンジンの外で出したもの、または別のジョブと重なっていれば、その説明。 */
export function conflict(ledger: Ledger, job: Pick<Job, "id" | "key" | "network" | "media" | "postId">): string | null {
  const other = Object.values(ledger.jobs).find(entry => entry.id !== job.id && entry.key === job.key && isActive(entry.state) && !isOpen(entry));
  if (other) return `同じ素材が「${other.title}」として${networkLabels[job.network]}へ送信済みです。`;
  const past = ledger.past.find(entry => entry.network === job.network && ((!!job.media && entry.sha256 === job.media.sha256) || entry.ref === job.postId));
  return past ? `${networkLabels[job.network]}へはエンジンの外で${past.state === "published" ? "公開" : "予約"}済みです(${past.source} ${past.ref})。` : null;
}

/** 取り込んだ1件を台帳へ。すでに外へ出したものは絶対に書き換えない。 */
export function upsert(ports: Ports, config: Config, ledger: Ledger, item: Item, now: number): string | null {
  const id = ports.sha256(JSON.stringify([item.network, item.postId])).slice(0, 20);
  const key = contentKey(ports, config, item);
  const existing = ledger.jobs[id];
  const twin = Object.values(ledger.jobs).find(job => job.id !== id && job.key === key && isActive(job.state));
  if (twin) return `同じ素材・投稿先の「${twin.title}」が登録済みです。`;
  if (existing && !isOpen(existing)) {
    return existing.key === key || !isActive(existing.state) ? null : `「${item.title}」は${networkLabels[item.network]}へ送信済みのため、差し替えは反映しません。`;
  }
  const copy = item.copy;
  const review: Review = { ...emptyReview, ...config.reviewDefaults[item.series], ...withoutNull(item.review), ...ledger.reviews[item.postId] };
  const timing = item.at ? "fixed" as const : "auto" as const;
  if (!existing) {
    const past = conflict(ledger, { id, key, network: item.network, media: item.media, postId: item.postId });
    if (past) return past;
    ledger.jobs[id] = {
      id, key, postId: item.postId, series: item.series, order: item.order, title: item.title, network: item.network, copy, media: item.media,
      at: item.at ?? 0, timing, state: "held", reasons: [], review, grant: item.grant, external: {}, attempts: 0,
      history: [{ at: now, state: "held", note: "取り込み" }],
    };
    return null;
  }
  Object.assign(existing, { key, title: item.title, order: item.order, series: item.series, copy, media: item.media, review, grant: item.grant });
  // 画面で日時を決め直したものは、指示書の時刻で巻き戻さない。
  if (!existing.pinned && (item.at || existing.timing === "fixed")) Object.assign(existing, { at: item.at ?? 0, timing });
  return null;
}
const withoutNull = (review: Partial<Review>) => Object.fromEntries(Object.entries(review).filter(([, value]) => value !== null && value !== undefined));

/** 媒体側のIDは1つの投稿にしか結びつかない。 */
export function claimExternal(ledger: Ledger, job: Job, postId: string) {
  if (Object.values(ledger.jobs).some(other => other.id !== job.id && other.network === job.network && other.external.postId === postId)) {
    throw new Error(`外部ID ${postId} は別の投稿に登録済みです。`);
  }
  job.external.postId = postId;
}

/** 台帳の中だけで済む操作。外部の取消が要るものは呼び出し側に返す。 */
export function applyCommand(ledger: Ledger, command: Command, now: number): { cancel?: Job; withdraw?: boolean; note: string } {
  const job = "jobId" in command ? ledger.jobs[command.jobId] : undefined;
  if ("jobId" in command && !job) throw new Error("対象の投稿が見つかりません。");
  switch (command.type) {
    case "pause": ledger.paused = { at: now, reason: command.reason || "緊急停止" }; return { withdraw: command.withdraw, note: "緊急停止しました。" };
    case "resume": ledger.paused = null; return { note: "再開しました。" };
    case "mode": ledger.modes[command.series] = command.mode; return { note: "投稿方式を切り替えました。" };
    case "quota": ledger.quotaExtra[command.month] = command.count; return { note: "台帳外の使用数を記録しました。" };
    case "review": {
      ledger.reviews[command.postId] = command.review;
      for (const entry of Object.values(ledger.jobs)) if (entry.postId === command.postId && isOpen(entry)) entry.review = { ...command.review };
      return { note: "確認事項を記録しました。" };
    }
    case "claim":
      if (!ledger.past.some(past => past.source === "STUDIO" && past.network === command.network && past.sha256 === command.sha256)) {
        ledger.past.push({ source: "STUDIO", ref: command.note, network: command.network, sha256: command.sha256, at: fromJst(command.at), state: "scheduled", metricool: true });
      }
      return { note: "エンジン外の投稿を記録しました。" };
    case "approve":
      if (job!.state !== "approval") throw new Error("承認待ちの投稿ではありません。");
      job!.approval = { by: "CEO", at: now, source: `操作 ${command.id}`, fingerprint: command.fingerprint };
      return { note: `「${job!.title}」を承認しました。` };
    case "reschedule": {
      if (!isOpen(job!)) throw new Error("送信後の投稿は日時を変えられません。取り消してからやり直してください。");
      const at = fromJst(command.at);
      if (!(at > now)) throw new Error("これからの日時を指定してください。");
      Object.assign(job!, { at, timing: "fixed", pinned: true });
      return { note: "日時を変更しました。" };
    }
    case "retry":
      // 結果不明からの再送は認めない。まず外部で未投稿を確かめ、「失敗」を記録してから。
      if (job!.state !== "failed") throw new Error("やり直せるのは、投稿されていないと確認できた失敗だけです。");
      move(job!, "held", now, "やり直し");
      Object.assign(job!, { attempts: 0, retryAt: undefined, external: {}, approval: undefined, ...(job!.timing === "auto" || job!.at <= now ? { at: 0, timing: "auto", pinned: true } : {}) });
      return { note: "やり直しに戻しました。" };
    case "record": {
      if (!["handoff", "processing", "scheduled", "unknown"].includes(job!.state)) throw new Error("結果を記録できる状態ではありません。");
      const evidence = command.evidence.trim();
      if (command.outcome === "published" || command.outcome === "scheduled") {
        const url = /^https:\/\/\S+$/.test(evidence) ? evidence : undefined;
        if (url) job!.external.url = url;
        claimExternal(ledger, job!, evidence.slice(0, 200));
      }
      move(job!, command.outcome, now, `手動照合: ${evidence}`);
      return { note: "結果を記録しました。" };
    }
    case "cancel":
      if (isOpen(job!)) { move(job!, "cancelled", now, "取消"); return { note: "取り消しました。" }; }
      if (job!.state === "sending") throw new Error("送信中です。結果が出てから取り消してください。");
      if (!isActive(job!.state) || job!.state === "published") throw new Error("取り消せる状態ではありません。");
      return { cancel: job, note: "取消を依頼しました。" };
  }
}
