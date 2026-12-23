import { useEffect, useRef, useState } from "react";
import { useDriveConnection } from "../../components/DriveConnection";
import { withDeadline } from "../../lib/deadline";
import { validate } from "../analytics/model";
import { importAnalytics } from "../analytics/store";
import { linkEngine, loadStatus, readLink, sendCommand, type Access, type EngineLink } from "./engineClient";
import { jobLabels, modeLabels, modes, networkLabels, routeLabels, seriesLabels, seriesNames, STATUS_STALE_MS, type CommandBody, type EngineStatus, type Mode, type Review, type StatusJob } from "./engineContract";
import EnginePostForm from "./EnginePostForm";

const when = (value: string) => new Date(value).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const filters = { action: "確認が必要", upcoming: "これから", done: "公開済み", all: "すべて" } as const;
type Filter = keyof typeof filters;
const matches = (job: StatusJob, filter: Filter) => filter === "all" ||
  (filter === "action" ? ["held", "approval", "unknown", "failed"].includes(job.state) || (job.state === "handoff" && job.route === "manual")
    : filter === "done" ? job.state === "published" : !["published", "cancelled", "failed"].includes(job.state));

export default function EnginePanel() {
  const drive = useDriveConnection();
  const [link, setLink] = useState<EngineLink | undefined>(readLink);
  const [status, setStatus] = useState<EngineStatus>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [filter, setFilter] = useState<Filter>("action");
  const [sent, setSent] = useState<Record<string, string>>({});
  const [evidence, setEvidence] = useState<Record<string, string>>({});
  const [outside, setOutside] = useState("");
  const [times, setTimes] = useState<Record<string, string>>({});
  const [reviews, setReviews] = useState<Record<string, Review>>({});
  const controller = useRef<AbortController>();
  useEffect(() => () => controller.current?.abort(), []);

  const run = async (action: (token: string, signal: AbortSignal) => Promise<string>) => {
    if (controller.current) return;
    if (!drive.connection) { setMessage("先に設定からGoogle Driveへ接続してください。"); return; }
    const token = drive.connection.token, job = controller.current = new AbortController();
    setBusy(true); setMessage("");
    try { setMessage(await withDeadline(job.signal, 300_000, signal => action(token, signal))); }
    catch (error) { if (!job.signal.aborted) setMessage(error instanceof Error && error.name !== "AbortError" ? error.message : "中断しました。"); }
    finally { controller.current = undefined; setBusy(false); }
  };
  const refresh = (target = link) => run(async (token, signal) => {
    if (!target) return "";
    setStatus(await loadStatus(target, token, signal));
    setSent({});
    return "最新の状態を読みました。";
  });
  const access = (token: string, signal: AbortSignal): Access => {
    if (!link || !status) throw new Error("先に投稿エンジンの状態を読んでください。");
    return { link, status, config: drive.config, token, signal };
  };
  const command = (key: string, body: CommandBody, done: string) => run(async (token, signal) => {
    await sendCommand(access(token, signal), body);
    setSent(previous => ({ ...previous, [key]: done }));
    return `${done} 次の実行(最大10分ほど)で反映されます。`;
  });

  if (!link || !status) return <section className="card">
    <h2>クラウド投稿エンジン</h2>
    <p>STUDIOを閉じていても、Google Driveの納品を検査・予約・照合する仕組みです。</p>
    <div className="row-buttons">
      {link && <button type="button" disabled={busy} onClick={() => void refresh()}>状態を読む</button>}
      <button type="button" disabled={busy} onClick={() => void run(async (token, signal) => {
        const next = await linkEngine(drive.config, token, signal);
        setLink(next);
        setStatus(await loadStatus(next, token, signal));
        return "接続しました。";
      })}>{link ? "状態ファイルを選び直す" : "状態ファイルを選んで接続"}</button>
    </div>
    <p role="status">{busy ? "確認中…" : message}</p>
  </section>;

  const stale = Date.now() - Date.parse(status.generatedAt) > STATUS_STALE_MS;
  const jobs = status.jobs.filter(job => matches(job, filter));
  const reviewOf = (job: StatusJob) => reviews[job.postId] ?? job.review;
  return <>
    <section className="card">
      <h2>クラウド投稿エンジン</h2>
      <p><strong>{status.env === "sim" ? "模擬運転(SNSには投稿しません)" : `本番運転(${status.live.map(network => networkLabels[network]).join("・")})`}</strong>
        {" · "}{when(status.generatedAt)} 時点</p>
      {stale && <p role="alert">1時間以上更新されていません。エンジンが止まっている可能性があります。</p>}
      {status.paused && <p role="alert">緊急停止中です。{status.paused.reason}</p>}
      <div className="row-buttons">
        <button type="button" disabled={busy} onClick={() => void refresh()}>最新にする</button>
        {status.paused
          ? <button type="button" disabled={busy || !!sent.pause} onClick={() => void command("pause", { type: "resume" }, "再開を依頼しました。")}>再開する</button>
          : <button type="button" className="danger" disabled={busy || !!sent.pause} onClick={() => {
            if (!confirm("自動投稿を緊急停止します。\n新しい送信を止め、予約済みの投稿の取り下げも試みます。")) return;
            void command("pause", { type: "pause", withdraw: true, reason: "STUDIOから緊急停止" }, "緊急停止を依頼しました。");
          }}>緊急停止</button>}
      </div>
      <p role="status">{busy ? "処理中…" : message}</p>
      {status.attention.length > 0 && <div role="alert"><h3>要対応({status.attention.length}件)</h3><ul>{status.attention.map(line => <li key={line}>{line}</li>)}</ul></div>}
      <h3>在庫と無料枠</h3>
      <dl className="spec">
        {status.stock.map(row => <div key={row.series + row.network}><dt>{seriesLabels[row.series]}・{networkLabels[row.network]}</dt>
          <dd>途切れず{row.days}日分<span className="muted"> ・ 予定 {row.reserved}本 ・ 確認待ち {row.waiting}本</span></dd></div>)}
        {status.quota.map(row => <div key={row.month}><dt>Metricool {row.month}</dt><dd>{row.used} / {row.limit}本</dd></div>)}
      </dl>
      <details><summary>Metricoolの使用数を合わせる</summary>
        <label>{status.quota[0].month}に、この一覧と漫画投稿キューの外で使った本数<input type="number" min="0" max="1000" value={outside} onChange={event => setOutside(event.target.value)} /></label>
        <button type="button" disabled={busy || !/^\d+$/.test(outside)} onClick={() => void command("quota", { type: "quota", month: status.quota[0].month, count: Number(outside) }, "使用数を送りました。")}>記録</button>
      </details>
      <details><summary>投稿方式の切り替え</summary>
        {seriesNames.map(series => <label key={series}>{seriesLabels[series]}<select disabled={busy} value={status.modes[series]} onChange={event => {
          const mode = event.target.value as Mode;
          if (mode === "auto" && !confirm(`${seriesLabels[series]}を完全自動にします。検査に通ったものは、個別の承認なしで投稿されます。`)) return;
          void command(`mode-${series}`, { type: "mode", series, mode }, `${seriesLabels[series]}を${modeLabels[mode]}に変えるよう依頼しました。`);
        }}>{modes.map(mode => <option key={mode} value={mode}>{modeLabels[mode]}</option>)}</select>{sent[`mode-${series}`] && <span className="muted">依頼済み</span>}</label>)}
      </details>
      {status.analytics.length > 0 && <button type="button" disabled={busy} onClick={() => void run(async () => {
        const { changed } = await importAnalytics(status.analytics.map(validate));
        return `経営分析へ${changed}件を取り込みました。`;
      })}>再生数・反応を経営分析へ取り込む</button>}
      {status.rejected.length > 0 && <details><summary>取り込めなかったもの({status.rejected.length}件)</summary>
        <ul>{status.rejected.map((row, index) => <li key={index}>{row.name}<br /><span className="muted">{row.reason}</span></li>)}</ul></details>}
    </section>
    <EnginePostForm disabled={busy} networks={["instagram", "tiktok", "youtube", "x", "threads"]} submit={send => run((token, signal) => send(access(token, signal)))} />
    <section className="card">
      <h3>投稿の一覧</h3>
      <label>表示<select value={filter} onChange={event => setFilter(event.target.value as Filter)}>
        {(Object.keys(filters) as Filter[]).map(key => <option key={key} value={key}>{filters[key]}({status.jobs.filter(job => matches(job, key)).length})</option>)}
      </select></label>
      {!jobs.length && <p>該当する投稿はありません。</p>}
      {jobs.map(job => <div className="publisher-network" key={job.id}>
        <strong>{job.title}</strong>
        <p>{networkLabels[job.network]} · {jobLabels[job.state]}{job.at && ` · ${when(job.at)}`}{job.route && <span className="muted"> · {routeLabels[job.route]}</span>}</p>
        {job.reasons.length > 0 && <ul>{job.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
        {job.metrics && <p className="muted">再生 {job.metrics.views ?? "—"} ・ いいね {job.metrics.likes ?? "—"} ・ コメント {job.metrics.comments ?? "—"}</p>}
        {job.url && <p><a href={job.url} target="_blank" rel="noreferrer">投稿を開く</a></p>}
        <details><summary>内容を確認</summary>
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{job.text}</pre>
          <p className="muted">{job.mediaName ?? "素材なし"}{job.sha256 && ` · SHA-256 ${job.sha256.slice(0, 12)}`}{job.approvedBy && ` · 承認 ${job.approvedBy}`}</p>
        </details>
        {sent[job.id] ? <p className="muted">{sent[job.id]}</p> : <>
          {job.state === "held" && (!job.review.rights || !job.review.ai || (job.network === "youtube" && job.review.madeForKids === null)) && <fieldset disabled={busy}>
            <legend>投稿前の確認</legend>
            <label className="check"><input type="checkbox" checked={reviewOf(job).rights === "confirmed"} onChange={event => setReviews({ ...reviews, [job.postId]: { ...reviewOf(job), rights: event.target.checked ? "confirmed" : null } })} />第三者の権利を確認した</label>
            <label>生成AIの表示<select value={reviewOf(job).ai ?? ""} onChange={event => setReviews({ ...reviews, [job.postId]: { ...reviewOf(job), ai: (event.target.value || null) as Review["ai"] } })}>
              <option value="">選択してください</option><option value="none">不要</option><option value="caption">本文に明記してある</option><option value="platform">媒体のAI表示が必要</option></select></label>
            <label>子ども向け<select value={reviewOf(job).madeForKids === null ? "" : String(reviewOf(job).madeForKids)} onChange={event => setReviews({ ...reviews, [job.postId]: { ...reviewOf(job), madeForKids: event.target.value ? event.target.value === "true" : null } })}>
              <option value="">選択してください</option><option value="false">いいえ</option><option value="true">はい</option></select></label>
            <button type="button" onClick={() => void command(job.id, { type: "review", postId: job.postId, review: reviewOf(job) }, "確認事項を送りました。")}>確認を記録</button>
          </fieldset>}
          <div className="row-buttons">
            {job.state === "approval" && <button type="button" disabled={busy} onClick={() => void command(job.id, { type: "approve", jobId: job.id, fingerprint: job.fingerprint }, "承認を送りました。")}>この内容・日時で承認</button>}
            {job.state === "failed" && <button type="button" disabled={busy} onClick={() => void command(job.id, { type: "retry", jobId: job.id }, "やり直しを依頼しました。")}>やり直す</button>}
            {!["published", "cancelled", "failed", "sending"].includes(job.state) && <button type="button" disabled={busy} onClick={() => {
              if (confirm(`「${job.title}」(${networkLabels[job.network]})の投稿を取り消します。`)) void command(job.id, { type: "cancel", jobId: job.id }, "取消を依頼しました。");
            }}>取り消す</button>}
          </div>
          {["held", "approval", "ready"].includes(job.state) && <details><summary>日時を変える</summary>
            <label>日本時間<input type="datetime-local" value={times[job.id] ?? job.at.slice(0, 16)} onChange={event => setTimes({ ...times, [job.id]: event.target.value })} /></label>
            <button type="button" disabled={busy || !times[job.id]} onClick={() => void command(job.id, { type: "reschedule", jobId: job.id, at: times[job.id] }, "日時の変更を依頼しました。変更後の日時で承認し直してください。")}>日時を変更</button>
          </details>}
          {["handoff", "unknown", "scheduled", "processing"].includes(job.state) && <details open={job.state === "unknown"}><summary>結果を記録する</summary>
            <p className="muted">媒体またはPlannerで実際に確かめてから記録してください。</p>
            <label>投稿URL・予約ID・確認した内容<input value={evidence[job.id] ?? ""} maxLength={300} onChange={event => setEvidence({ ...evidence, [job.id]: event.target.value })} /></label>
            <div className="row-buttons">{(["published", "failed", "cancelled"] as const).map(outcome => <button type="button" key={outcome} disabled={busy || !evidence[job.id]?.trim()}
              onClick={() => void command(job.id, { type: "record", jobId: job.id, outcome, evidence: evidence[job.id].trim() }, "結果を送りました。")}>
              {outcome === "published" ? "公開を確認" : outcome === "failed" ? "投稿されていない" : "取消を確認"}</button>)}</div>
          </details>}
        </>}
      </div>)}
    </section>
  </>;
}
