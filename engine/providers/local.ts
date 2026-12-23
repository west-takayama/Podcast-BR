// 外へ何も送らない2つ。手動投稿と、模擬投稿。
import type { Context, Job, Outcome, Provider, Route } from "../core/types";

/** 人が投稿し、結果を画面から記録する。X はここ(公式APIが有料、Metricool無料プランも対象外)。 */
export const manual: Provider = {
  lead: 0, notice: 0, catchUp: true,
  unavailable: () => null,
  send(job, context) { job.external.requestId ??= context.ports.uuid(); context.asset(); return { kind: "handoff", note: "投稿の時刻です。手動で投稿し、結果を記録してください。" }; },
  check: job => job.state === "sending" ? { kind: "handoff", note: "手動で投稿し、結果を記録してください。" } : { kind: "same" },
  cancel: () => ({ kind: "cancelled", note: "手動投稿を取り消しました。" }),
};

/**
 * 本番と同じ手順を、外へ出さずに最後まで通す。予約できる経路は予約 → 時刻に公開、
 * できない経路は時刻に公開、という違いも本番に合わせる。
 */
export function simulate(route: Route, real: Provider): Provider {
  const reserved = route === "metricool" || route === "youtube";
  const finish = (job: Job): Outcome => {
    job.external.url = `https://example.invalid/${job.network}/${job.external.postId}`;
    return { kind: "published", note: "模擬: 公開(実際には投稿していません)" };
  };
  return {
    lead: real.lead, notice: real.notice, catchUp: real.catchUp,
    // 認証などの準備が無くても流れは試せる。素材と文面の条件は本番と同じ検査を通る。
    unavailable: () => null,
    send(job: Job, context: Context) {
      context.asset();
      job.external.postId = `sim-${context.ports.uuid().slice(0, 8)}`;
      context.persist();
      if (reserved && job.at > context.ports.now()) return { kind: "scheduled", note: "模擬: 予約" };
      return context.ports.now() >= job.at ? finish(job) : { kind: "processing", note: "模擬: 準備完了" };
    },
    check(job, { ports, mayPublish }) {
      if (!job.external.postId) return { kind: "rejected", note: "模擬: 未送信を確認", retry: true };
      // 予約済みのものは媒体側で公開されるので、エンジンを止めても止まらない。ここも本番と同じ。
      return ports.now() >= job.at && (reserved || mayPublish()) ? finish(job) : { kind: "same" };
    },
    cancel: () => ({ kind: "cancelled", note: "模擬: 取消" }),
    measure: job => ({ views: parseInt(job.key.slice(0, 3), 16), likes: parseInt(job.key.slice(3, 5), 16) }),
  };
}
