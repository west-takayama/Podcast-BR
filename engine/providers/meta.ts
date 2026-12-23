// Instagram・Threads 公式API。どちらも「コンテナを作る → 処理を待つ → 公開する」の2段階で、
// 予約機能は無い。30分前にコンテナを用意し、予定時刻に公開する。
//
// 公開の応答が失われても、コンテナの状態を聞けば公開されたかどうかが確定する。
import { isImage, postText } from "../core/checks";
import { LATE_MS } from "../core/schedule";
import type { Context, Job, Outcome, Provider } from "../core/types";
import { call, ok, prepFailure, publishFailure, query } from "./http";

const MINUTE = 60_000, DAY = 86_400_000;
const sites = {
  instagram: { host: "https://graph.instagram.com/v24.0", refresh: "https://graph.instagram.com/refresh_access_token", grant: "ig_refresh_token", token: "IG_TOKEN", user: "IG_USER_ID",
    create: "media", publish: "media_publish", status: "status_code" },
  threads: { host: "https://graph.threads.net/v1.0", refresh: "https://graph.threads.net/refresh_access_token", grant: "th_refresh_token", token: "THREADS_TOKEN", user: "THREADS_USER_ID",
    create: "threads", publish: "threads_publish", status: "status" },
} as const;
const siteOf = (job: Job) => sites[job.network as keyof typeof sites];

function access(job: Job, { ports }: Context) {
  const site = siteOf(job);
  const token = ports.secret.get(site.token), user = ports.secret.get(site.user);
  return token && user ? { site, token, user, headers: { Authorization: `Bearer ${token}` } } : null;
}

/** 60日で切れる認証を、切れる前に更新する。失敗しても投稿は続け、期限が近ければ知らせる。 */
export function refreshTokens(context: Context): string[] {
  const { ports } = context, now = ports.now(), notes: string[] = [];
  for (const [network, site] of Object.entries(sites)) {
    const token = ports.secret.get(site.token);
    if (!token) continue;
    const last = Number(ports.secret.get(site.token + "_AT") ?? 0);
    if (now - last < 7 * DAY) continue;
    const reply = call(ports, { method: "GET", url: `${site.refresh}?${query({ grant_type: site.grant, access_token: token })}` });
    if (ok(reply) && typeof reply.body.access_token === "string") {
      ports.secret.set(site.token, reply.body.access_token);
      ports.secret.set(site.token + "_AT", String(now));
    } else if (last && now - last > 45 * DAY) notes.push(`${network}の認証がまもなく切れます。更新できていません。`);
  }
  return notes;
}

function dropCopy(job: Job, { ports }: Context) {
  if (!job.external.publicCopy) return;
  try { ports.drive.remove(job.external.publicCopy); delete job.external.publicCopy; } catch { /* 次の確認でもう一度消す */ }
}

function prepare(job: Job, context: Context): Outcome {
  const auth = access(job, context)!;
  const { site, user, headers } = auth, { ports } = context;
  const text = postText(job.copy);
  const fields: Record<string, string> = job.network === "instagram" ? { caption: text } : { text };
  if (job.media) {
    context.asset();
    const copy = ports.drive.publish(job.media, job.network === "instagram" && job.media.mime === "image/png");
    job.external.publicCopy = copy.id;
    context.persist();
    const image = isImage(job.media.mime);
    if (job.network === "threads" || !image) fields.media_type = image ? "IMAGE" : job.network === "instagram" ? "REELS" : "VIDEO";
    fields[image ? "image_url" : "video_url"] = copy.url;
    if (image && job.media.alt) fields.alt_text = job.media.alt;
  } else fields.media_type = "TEXT";
  const reply = call(ports, { method: "POST", url: `${site.host}/${user}/${site.create}`, headers, contentType: "application/x-www-form-urlencoded", body: query(fields) });
  if (!ok(reply) || typeof reply.body.id !== "string") { dropCopy(job, context); return prepFailure(reply, "投稿の準備"); }
  job.external.container = reply.body.id;
  return { kind: "processing", note: "投稿の準備ができました。予定時刻に公開します。" };
}

function finish(job: Job, context: Context, id: string): Outcome {
  const { site, headers } = access(job, context)!;
  job.external.postId = id;
  dropCopy(job, context);
  const link = call(context.ports, { method: "GET", url: `${site.host}/${id}?fields=permalink`, headers });
  if (ok(link) && typeof link.body.permalink === "string") job.external.url = link.body.permalink;
  return { kind: "published", note: "公開しました。" };
}

function advance(job: Job, context: Context): Outcome {
  const auth = access(job, context);
  if (!auth) return { kind: "same" };
  const { site, user, headers } = auth, { ports } = context;
  // 準備の途中で落ちた。コンテナは公開されないまま24時間で消えるので、作り直しても二重にならない。
  if (!job.external.container) { dropCopy(job, context); return { kind: "rejected", note: "投稿の準備が途中で止まりました。", retry: true }; }
  const reply = call(ports, { method: "GET", url: `${site.host}/${job.external.container}?fields=${site.status}`, headers });
  if (!ok(reply)) return { kind: "same" };
  switch (reply.body[site.status]) {
    case "PUBLISHED": {
      // 公開の応答だけが失われていた。最近の投稿から本文が同じものを探して、IDを取り戻す。
      const recent = call(ports, { method: "GET", url: `${site.host}/${user}/${site.create}?${query({ fields: job.network === "instagram" ? "id,caption,timestamp" : "id,text,timestamp", limit: "10" })}`, headers });
      const text = postText(job.copy);
      const match = ok(recent) && recent.body.data?.find((item: any) => (item.caption ?? item.text ?? "") === text);
      if (match) return finish(job, context, String(match.id));
      dropCopy(job, context);
      return { kind: "published", note: "公開を確認しました(投稿IDは取得できていません)。" };
    }
    case "FINISHED": {
      if (ports.now() < job.at || !context.mayPublish()) return { kind: "same" };
      if (ports.now() > job.at + LATE_MS) {
        dropCopy(job, context);
        delete job.external.container;
        return { kind: "rejected", note: "予定時刻を大きく過ぎたため、公開せずに戻しました。", retry: true };
      }
      if (job.state === "unknown" || job.state === "sending") return { kind: "processing", note: "まだ公開されていないことを確認しました。" };
      const sent = call(ports, { method: "POST", url: `${site.host}/${user}/${site.publish}`, headers, contentType: "application/x-www-form-urlencoded", body: query({ creation_id: job.external.container }) });
      return ok(sent) && typeof sent.body.id === "string" ? finish(job, context, sent.body.id) : publishFailure(sent, "公開");
    }
    case "ERROR": case "EXPIRED":
      dropCopy(job, context);
      delete job.external.container;
      return { kind: "rejected", note: reply.body[site.status] === "ERROR" ? "媒体が素材を処理できませんでした。" : "準備の期限(24時間)が切れました。", retry: true };
    default: return { kind: "same" };
  }
}

export const meta: Provider = {
  lead: 30 * MINUTE, notice: 0, catchUp: true,
  unavailable(job, context) {
    if (!access(job, context)) return `${job.network === "instagram" ? "Instagram" : "Threads"}公式APIの認証が未設定です。`;
    return job.media && !context.config.allowPublicCopy ? "公式APIへ素材を渡すための一時公開が許可されていません。" : null;
  },
  send: prepare,
  check: advance,
  cancel(job, context) {
    // コンテナは公開しなければ消える。公開の途中だったときだけは、結果を確かめてからにする。
    if (job.state !== "processing") return { kind: "same" };
    dropCopy(job, context);
    return { kind: "cancelled", note: "公開前に取り消しました。" };
  },
  measure(job, context) {
    const auth = access(job, context);
    if (!auth || !job.external.postId || !/^\d+$/.test(job.external.postId)) return null;
    const names = job.network === "instagram" ? "views,likes,comments,shares" : "views,likes,replies,reposts";
    const reply = call(context.ports, { method: "GET", url: `${auth.site.host}/${job.external.postId}/insights?metric=${names}`, headers: auth.headers });
    if (!ok(reply)) return null;
    const value = (name: string) => reply.body.data?.find((entry: any) => entry.name === name)?.values?.[0]?.value as number | undefined;
    return { views: value("views"), likes: value("likes"), comments: value("comments") ?? value("replies"), shares: value("shares") ?? value("reposts") };
  },
};
