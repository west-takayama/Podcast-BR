// YouTube 公式API。Apps Script を動かす本人の権限で呼ぶので、キーを保管しなくてよい。
// 予約は YouTube 側に持たせる(非公開 + publishAt)ため、時刻は正確。
import { postText } from "../core/checks";
import type { Context, Job, Outcome, Provider } from "../core/types";
import { call, ok, prepFailure, publishFailure, query, type Reply } from "./http";

const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";
const MINUTE = 60_000;
const auth = ({ ports }: Context) => ({ Authorization: `Bearer ${ports.googleToken()}` });
const linkOf = (id: string) => `https://www.youtube.com/shorts/${id}`;

function accepted(job: Job, reply: Reply, context: Context): Outcome {
  const video = reply.body;
  if (typeof video.id !== "string") return { kind: "unknown", note: "動画IDを受け取れませんでした。" };
  job.external.postId = video.id;
  job.external.url = linkOf(video.id);
  delete job.external.uploadUrl;
  // 頼んだとおりに受け付けられたとは限らない。返ってきた公開設定で判断する。
  if (video.status?.privacyStatus === "public") return { kind: "published", note: "公開しました。" };
  if (video.status?.publishAt && Math.abs(Date.parse(video.status.publishAt) - job.at) < MINUTE) return { kind: "scheduled", note: "YouTubeで予約しました。" };
  return { kind: "processing", note: `アップロード済み。公開設定は ${video.status?.privacyStatus ?? "不明"} で、予約は確認できていません。${context.ports.now() > job.at ? "YouTube Studioで確認してください。" : ""}` };
}

/** 応答が失われたとき。アップロード先に「どこまで届いたか」を聞けば、完了していたかが分かる。 */
function resume(job: Job, context: Context): Outcome {
  const { ports } = context;
  // アップロード先は送る前に台帳へ書く。書かれていなければ、1バイトも送っていない。
  if (!job.external.uploadUrl) return { kind: "rejected", note: "アップロードを始める前に止まりました。", retry: true };
  const reply = call(ports, { method: "PUT", url: job.external.uploadUrl, headers: { ...auth(context), "Content-Range": `bytes */${job.media!.bytes}` }, body: "" });
  if (!reply) return { kind: "same" };
  if (ok(reply)) return accepted(job, reply, context);
  // 途中までしか届いていないアップロードは動画にならない。安全にやり直せる。
  if (reply.response.status === 308) return { kind: "rejected", note: "アップロードが途中で切れていました。", retry: true };
  // アップロード先が失効している。チャンネルの最近の投稿から探す。見つからなくても「無い」とは断定しない。
  const channel = call(ports, { method: "GET", url: `${API}/channels?${query({ part: "contentDetails", mine: "true" })}`, headers: auth(context) });
  const uploads = ok(channel) && channel.body.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  const recent = uploads ? call(ports, { method: "GET", url: `${API}/playlistItems?${query({ part: "snippet", playlistId: uploads, maxResults: "20" })}`, headers: auth(context) }) : null;
  const found = ok(recent) && recent.body.items?.find((item: any) => item.snippet?.title === job.copy.title && Date.parse(item.snippet.publishedAt) >= (job.sentAt ?? 0) - MINUTE);
  if (found) { job.external.postId = found.snippet.resourceId.videoId; return youtube.check({ ...job, state: "processing" }, context); }
  return { kind: "unknown", note: "アップロードの結果を確認できません。YouTube Studioで同じ動画がないか確認してください。" };
}

export const youtube: Provider = {
  lead: 24 * 60 * MINUTE, notice: 15 * MINUTE, catchUp: true,
  unavailable: job => job.media ? null : "YouTubeには動画が必要です。",
  send(job, context) {
    const { ports } = context;
    const bytes = context.asset();
    const future = job.at > ports.now() + 5 * MINUTE;
    const open = call(ports, { method: "POST", url: UPLOAD, contentType: "application/json; charset=UTF-8",
      headers: { ...auth(context), "X-Upload-Content-Type": job.media!.mime, "X-Upload-Content-Length": String(bytes.length) },
      body: JSON.stringify({
        snippet: { title: job.copy.title, description: postText(job.copy), tags: job.copy.hashtags.map(tag => tag.replace(/^[#＃]/, "")).slice(0, 15), categoryId: "22" },
        status: { privacyStatus: future ? "private" : job.copy.visibility, ...(future && job.copy.visibility === "public" ? { publishAt: new Date(job.at).toISOString() } : {}),
          selfDeclaredMadeForKids: job.review.madeForKids === true, containsSyntheticMedia: job.review.ai === "platform" },
      }) });
    const location = open?.response.headers.location;
    if (!ok(open) || !location) return prepFailure(open, "アップロードの開始");
    if (!/^https:\/\/www\.googleapis\.com\/upload\/youtube\//.test(location)) return { kind: "rejected", note: "アップロード先を確認できませんでした。", retry: false };
    job.external.uploadUrl = location;
    context.persist();
    const sent = call(ports, { method: "PUT", url: location, headers: auth(context), contentType: job.media!.mime, body: bytes });
    return ok(sent) ? accepted(job, sent, context) : publishFailure(sent, "動画のアップロード");
  },
  check(job, context) {
    if (!job.external.postId) return resume(job, context);
    const reply = call(context.ports, { method: "GET", url: `${API}/videos?${query({ part: "status", id: job.external.postId })}`, headers: auth(context) });
    if (!ok(reply)) return { kind: "same" };
    const status = reply.body.items?.[0]?.status;
    if (!status) return { kind: "unknown", note: "YouTubeに動画が見つかりません。削除されていないか確認してください。" };
    if (status.uploadStatus === "failed" || status.uploadStatus === "rejected") return { kind: "rejected", note: `YouTubeが受け付けませんでした(${status.failureReason ?? status.rejectionReason ?? "理由不明"})。`, retry: false };
    job.external.url ??= linkOf(job.external.postId);
    if (status.privacyStatus === "public") return { kind: "published", note: "公開を確認しました。" };
    if (status.publishAt && Math.abs(Date.parse(status.publishAt) - job.at) < MINUTE) return job.state === "scheduled" ? { kind: "same" } : { kind: "scheduled", note: "予約を確認しました。" };
    return job.state === "processing" ? { kind: "same" } : { kind: "unknown", note: "YouTube側で公開日時が変わっています。YouTube Studioで確認してください。" };
  },
  cancel(job, context) {
    if (!job.external.postId) return { kind: "same" };
    // 動画は消さない。公開日時だけを外して非公開に戻す。
    const reply = call(context.ports, { method: "PUT", url: `${API}/videos?part=status`, contentType: "application/json", headers: auth(context),
      body: JSON.stringify({ id: job.external.postId, status: { privacyStatus: "private", selfDeclaredMadeForKids: job.review.madeForKids === true } }) });
    return ok(reply) && reply.body.status?.privacyStatus === "private" && !reply.body.status?.publishAt
      ? { kind: "cancelled", note: "YouTubeの予約を外し、非公開にしました。" } : { kind: "same" };
  },
  measure(job, context) {
    const reply = call(context.ports, { method: "GET", url: `${API}/videos?${query({ part: "statistics", id: job.external.postId! })}`, headers: auth(context) });
    const s = ok(reply) ? reply.body.items?.[0]?.statistics : null;
    const n = (value: unknown) => value === undefined ? undefined : Number(value);
    return s ? { views: n(s.viewCount), likes: n(s.likeCount), comments: n(s.commentCount) } : null;
  },
};
