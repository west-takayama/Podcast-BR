// Metricool。無料プランでは API を使えない(Advanced 以上)。使えるのは MCP と Planner だけなので、
// エンジンは依頼書を Drive に置き、既に Metricool MCP で予約を行っている A04 の定例タスクが
// 予約して結果を返す。追加費用0円で、STUDIO を閉じていても動く。
import { normalizeProvider } from "../../src/modules/publisher/providerResult";
import { claimExternal, move } from "../core/ledger";
import { postText } from "../core/checks";
import { jst } from "../core/schedule";
import type { Context, Job, Ledger, Provider } from "../core/types";
import { redact } from "./http";

export const requestSchema = "bridge-radio.engine.request.v1";
export const receiptSchema = "bridge-radio.engine.receipt.v1";
const HOUR = 3_600_000;

export function makeRequest(job: Job, context: Context, requestId: string) {
  const { config } = context;
  return {
    schema: requestSchema, requestId, idempotencyKey: job.key, brandId: config.brandId, postId: job.postId,
    destination: { network: job.network, account: config.accounts[job.network] ?? null },
    media: job.media && { driveFileId: job.media.fileId, filename: job.media.name, mimeType: job.media.mime, sha256: job.media.sha256, bytes: job.media.bytes, alt: job.media.alt ?? null },
    post: { title: job.copy.title, body: postText(job.copy), publishAt: jst(job.at), timezone: "Asia/Tokyo", visibility: job.copy.visibility, autoPublish: true, draft: false,
      madeForKids: job.network === "youtube" ? job.review.madeForKids : null },
    approval: job.approval && { by: job.approval.by, at: new Date(job.approval.at).toISOString(), source: job.approval.source, fingerprint: job.approval.fingerprint },
    issuedAt: new Date(context.ports.now()).toISOString(), expiresAt: new Date(job.at - HOUR / 2).toISOString(),
    checks: ["Plannerと媒体の履歴に同じ投稿がない", "添付ファイルのSHA-256が一致する", "日時・アカウント・本文が一致する", "取消依頼(cancel-*.json)が出ていない"],
  };
}

export const metricool: Provider = {
  lead: 7 * 24 * HOUR, notice: 12 * HOUR, catchUp: false,
  unavailable: (_job, { config }) => config.folders.requests && config.folders.receipts ? null : "依頼・結果フォルダが未設定です。",
  send(job, context) {
    const requestId = job.external.requestId ??= context.ports.uuid();
    context.persist();
    context.asset();
    context.ports.drive.create(context.config.folders.requests, `request-${requestId}.json`, JSON.stringify(makeRequest(job, context, requestId), null, 2));
    return { kind: "handoff", note: "A04へ予約を依頼しました。" };
  },
  check(job, { ports, config }) {
    if (job.state === "sending") {
      // 依頼書を置く途中で落ちた。依頼書があるかどうかで、頼んだかどうかが確定する。
      return ports.drive.list(config.folders.requests).some(file => file.name === `request-${job.external.requestId}.json`)
        ? { kind: "handoff", note: "依頼済みを確認しました。" } : { kind: "rejected", note: "依頼の途中で止まりました。", retry: true };
    }
    if (job.state === "handoff" && ports.now() > job.at) return { kind: "unknown", note: "予約の結果が届いていません。Plannerと媒体を確認してください。" };
    return { kind: "same" };
  },
  cancel(job, { ports, config }) {
    const requestId = job.external.requestId;
    if (!requestId) return { kind: "same" };
    ports.drive.create(config.folders.requests, `cancel-${requestId}.json`, JSON.stringify({
      schema: "bridge-radio.engine.cancel.v1", requestId, postId: job.postId, destination: job.network, externalId: job.external.postId ?? null, issuedAt: new Date(ports.now()).toISOString(),
    }, null, 2));
    // 外部で消えたと確かめるまで「取消済み」にはしない。
    return { kind: "same" };
  },
};

const id = (value: unknown) => typeof value === "string" && /^[\w-]{1,100}$/.test(value) ? value : undefined;
/** 結果ファイルを照合して反映する。依頼と一致しないもの、古いものは反映しない。 */
export function applyReceipt(ledger: Ledger, value: unknown, now: number): string {
  const v = value as Record<string, any> | null;
  if (!v || v.schema !== receiptSchema || !v.provider || typeof v.provider !== "object") throw new Error("結果ファイルの形式が違います。");
  const job = Object.values(ledger.jobs).find(entry => entry.external.requestId && entry.external.requestId === v.requestId);
  if (!job) throw new Error("対応する依頼がありません。");
  if (v.idempotencyKey !== job.key || v.network !== job.network || (v.sha256 ?? null) !== (job.media?.sha256 ?? null)) throw new Error(`「${job.title}」の依頼と結果が一致しません。`);
  const observedAt = Date.parse(v.observedAt);
  if (!(observedAt <= now + 5 * 60_000) || observedAt < (job.sentAt ?? 0) - 60_000) throw new Error(`「${job.title}」の結果の照合日時を確認してください。`);
  if (observedAt <= (job.external.observedAt ?? 0)) return "既に反映済みの結果です。";
  const state = normalizeProvider({ apiState: String(v.provider.apiState ?? ""), draft: v.provider.draft, autoPublish: v.provider.autoPublish });
  const postId = id(v.provider.postId);
  const map = { scheduled: "scheduled", processing: "processing", confirmation: "processing", published: "published", failed: "failed", cancelled: "cancelled", unknown: "unknown" } as const;
  const to = map[state as keyof typeof map];
  if (!to) throw new Error(`「${job.title}」は下書きのままです。自動公開の予約になっているか確認してください。`);
  if (["scheduled", "processing", "published"].includes(to) && !postId && !job.external.postId) throw new Error(`「${job.title}」の結果に予約IDがありません。`);
  if (postId && job.external.postId && postId !== job.external.postId) throw new Error(`「${job.title}」の予約IDが以前の結果と違います。二重予約を確認してください。`);
  if (postId) claimExternal(ledger, job, postId);
  move(job, to, now, `A04の結果: ${v.provider.apiState}${v.provider.detail ? " " + redact(String(v.provider.detail)) : ""}`);
  job.external.observedAt = observedAt;
  if (typeof v.provider.url === "string" && /^https:\/\/\S{1,300}$/.test(v.provider.url)) job.external.url = v.provider.url;
  const m = v.metrics;
  if (m && typeof m === "object") {
    const count = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0 ? n as number : undefined;
    job.metrics = { at: observedAt, views: count(m.views), likes: count(m.likes), comments: count(m.comments), shares: count(m.shares) };
  }
  return `「${job.title}」の結果を反映しました。`;
}
