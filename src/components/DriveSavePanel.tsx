import { measureStage } from "../lib/timing";
import { useEffect, useRef, useState } from "react";
import {
  DeliveryBlockedError, DriveSaveError, POSTING_FOLDER_ID, POSTING_FOLDER_URL, saveShortToDrive, verifyCandidateFolder,
  type DriveShort, type DriveTarget, type SavedShort,
} from "../lib/driveSave";
import { choosePostingFolder } from "../lib/driveOAuth";
import { useDriveConnection } from "./DriveConnection";
import { getEpisode } from "../lib/history";
import { postIssues } from "../lib/postLimits";

/** The parent's public RSS GUID, when this device's history recorded one. Local read only. */
async function rssGuidOf(clip: DriveShort) {
  if (!clip.parent) return null;
  try { return (await getEpisode(clip.parent.episodeId))?.publishedGuid ?? null; }
  catch { return null; }
}

type CompletedShort = DriveShort & { url: string };
type SaveRow =
  | { state: "saving"; stage: string; fraction: number }
  | { state: "saved"; receipt: SavedShort }
  | { state: "failed"; reason: string }
  | { state: "blocked"; reason: string };
const rowKey = (clip: CompletedShort, target: DriveTarget) => JSON.stringify([target, clip.url, clip.title, clip.description, clip.hashtags]);
const messageOf = (error: unknown) => error instanceof TypeError
  ? "Google Driveに接続できませんでした。通信を確認して再試行してください。"
  : error instanceof Error ? error.message : "保存できませんでした。";
const driveLink = (id: string) => "https://drive.google.com/open?id=" + encodeURIComponent(id);
const APPROVAL_NOTICE = "「投稿用に納品」は指定フォルダ「04_ショート動画」に保存し、CEO決裁により公開承認となります（自動投稿の対象）。" +
  "権利・AI申告・視聴者区分は未確認のまま引き渡されます。検討中の動画は「候補として保存」を使ってください。";

export default function DriveSavePanel({ videos, source, encoding }: {
  videos: CompletedShort[];
  source: Blob;
  encoding: boolean;
}) {
  const { config, connection, ready, statusText, openSettings, invalidate } = useDriveConnection();
  const [status, setStatus] = useState("");
  const [rows, setRows] = useState<Record<string, SaveRow>>({});
  const [batch, setBatch] = useState<{ number: number; total: number; target: DriveTarget }>();
  const [postingAccess, setPostingAccess] = useState<"unknown" | "needed" | "granted">("unknown");
  const operation = useRef<AbortController>();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current?.abort();
    };
  }, []);
  useEffect(() => {
    setPostingAccess("unknown");
    return () => operation.current?.abort();
  }, [connection?.token]);
  const row = (video: CompletedShort, target: DriveTarget) => rows[rowKey(video, target)];
  const unfinished = videos.filter(video => row(video, "candidate")?.state !== "saved");
  const failures = videos.filter(video => row(video, "candidate")?.state === "failed");

  const run = async (targets: CompletedShort[], target: DriveTarget) => {
    if (!ready || !connection || operation.current || encoding) return;
    const posting = target === "posting";
    const issues = !posting ? [] : targets.flatMap(clip => postIssues({ title: clip.title, body: [clip.description, clip.hashtags.join(" ")].filter(Boolean).join("\n\n") })
      .filter(issue => issue.blocked).map(issue => `・${issue.media}: ${issue.text}`));
    if (posting && !window.confirm(APPROVAL_NOTICE + (issues.length ? "\n\nこのままでは投稿できない所があります。\n" + issues.join("\n") : "") + "\n\n納品しますか？")) return;
    const controller = new AbortController();
    operation.current = controller;
    setStatus("");
    setBatch({ number: 1, total: targets.length, target });
    let completed = 0;
    let failed = 0;
    try {
      if (posting) {
        // drive.file sees the posting folder only after it was picked once. Matched by ID, not name.
        if (!await verifyCandidateFolder(connection.token, controller.signal, POSTING_FOLDER_ID)) {
          setPostingAccess("needed");
          throw new Error("「04_ショート動画」へのアクセスを許可してから納品してください。");
        }
        setPostingAccess("granted");
      } else if (!await verifyCandidateFolder(connection.token, controller.signal)) throw new Error("保存先フォルダを選び直してください。");
      for (const [index, clip] of targets.entries()) {
        if (controller.signal.aborted) break;
        setBatch({ number: index + 1, total: targets.length, target });
        const key = rowKey(clip, target);
        try {
          const rssGuid = await rssGuidOf(clip);
          const receipt = await measureStage("drive-save", () => saveShortToDrive({
            token: connection.token, project: config.project, source, clip: { ...clip, rssGuid }, signal: controller.signal, target,
            onProgress: (stage, fraction) => {
              if (mounted.current) setRows(prev => ({ ...prev, [key]: { state: "saving", stage, fraction } }));
            },
          }));
          completed++;
          if (mounted.current) setRows(prev => ({ ...prev, [key]: { state: "saved", receipt } }));
        } catch (error) {
          if (!mounted.current) return;
          const reason = controller.signal.aborted ? "中断しました。再試行できます。" : messageOf(error);
          setRows(prev => ({ ...prev, [key]: { state: error instanceof DeliveryBlockedError ? "blocked" : "failed", reason } }));
          if (controller.signal.aborted) break;
          failed++;
          if (error instanceof DriveSaveError && error.status === 401) {
            invalidate(connection.token);
            break;
          }
        }
      }
      if (mounted.current) setStatus(
        `${controller.signal.aborted ? "中断しました。" : ""}${posting ? "納品" : "保存"} 完了 ${completed}本、失敗 ${failed}本、未処理・中断 ${targets.length - completed - failed}本。`,
      );
    } catch (error) {
      if (mounted.current) {
        setStatus(messageOf(error));
        if (error instanceof DriveSaveError && error.status === 401) invalidate(connection.token);
      }
    } finally {
      operation.current = undefined;
      if (mounted.current) setBatch(undefined);
    }
  };

  const grantPosting = async () => {
    if (!connection || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setStatus("");
    try {
      await choosePostingFolder(config, connection.token, controller.signal);
      if (!await verifyCandidateFolder(connection.token, controller.signal, POSTING_FOLDER_ID)) throw new Error("「04_ショート動画」に保存できません。");
      if (mounted.current) { setPostingAccess("granted"); setStatus("「04_ショート動画」へのアクセスを確認しました。"); }
    } catch (error) {
      if (mounted.current && !(error instanceof DOMException && error.name === "AbortError")) setStatus(messageOf(error));
    } finally {
      operation.current = undefined;
    }
  };

  const busy = !!batch || encoding;
  const saveStatus = (video: CompletedShort, target: DriveTarget) => {
    const current = row(video, target);
    if (!current) return null;
    if (current.state === "saving") return <>　{current.stage} <progress aria-label={`${video.title}の${target === "posting" ? "納品" : "保存"}進捗`} value={current.fraction} max={1} /></>;
    if (current.state === "failed" || current.state === "blocked") return <p role="alert">{current.reason}</p>;
    const receipt = current.receipt;
    return <p>
      {target === "posting" ? (receipt.reused ? "納品済み（再送なし）" : "納品完了・公開承認済み") : (receipt.reused ? "保存済みの版を再利用" : "候補として保存完了")}
      {" · 候補 "}<code>{receipt.candidateId.slice(0, 12)}</code>
      {" · 版 "}<a href={driveLink(receipt.manifestId)} target="_blank" rel="noreferrer">{receipt.versionId.slice(0, 12)}</a>
      {target === "candidate" && (receipt.latestVersionId === receipt.versionId ? "（保存時の最新版）" : `（保存時の最新版 ${receipt.latestVersionId.slice(0, 12)}）`)}
      {" · "}<a href={driveLink(receipt.textId)} target="_blank" rel="noreferrer">TXT</a>
    </p>;
  };

  return (
    <details className="card fold">
      <summary>Googleドライブへ保存</summary>
      <p role="status">Google Drive：{statusText}</p>
      {!ready && <button type="button" onClick={openSettings}>設定でGoogle Drive連携を開く</button>}
      {ready && <div className="row-buttons">
        <button type="button" className="primary" disabled={!unfinished.length || busy} onClick={() => void run(unfinished, "candidate")}>
          完成動画をまとめて候補として保存
        </button>
        {!!failures.length && <button type="button" disabled={busy} onClick={() => void run(failures, "candidate")}>失敗分だけ再試行</button>}
      </div>}
      {ready && <p className="muted">{APPROVAL_NOTICE} 納品先 <a href={POSTING_FOLDER_URL} target="_blank" rel="noreferrer">04_ショート動画</a>（MP4・H.264・AAC・30fpsのみ）</p>}
      {ready && postingAccess === "needed" && <button type="button" disabled={busy} onClick={() => void grantPosting()}>「04_ショート動画」へのアクセスを許可</button>}
      {batch && <>
        <p role="status">{batch.target === "posting" ? "納品中" : "保存中"} {batch.number}本目 / 全{batch.total}本</p>
        <button type="button" onClick={() => operation.current?.abort()}>{batch.target === "posting" ? "納品を中断" : "Drive保存を中断"}</button>
      </>}
      {status && <p role="status">{status}</p>}
      <ul>
        {videos.map(video => {
          const candidate = row(video, "candidate");
          const delivery = row(video, "posting");
          return <li key={video.url}>
            <strong>{video.title}</strong>
            {saveStatus(video, "candidate")}
            {saveStatus(video, "posting")}
            {ready && <div className="row-buttons">
              {candidate?.state !== "saved" && <button type="button" disabled={busy} onClick={() => void run([video], "candidate")}>
                {candidate?.state === "failed" ? "候補保存を再試行" : "候補として保存"}
              </button>}
              {delivery?.state !== "saved" && <button type="button" disabled={busy} onClick={() => void run([video], "posting")}>
                {delivery?.state === "failed" ? "納品を再試行" : "投稿用に納品"}
              </button>}
            </div>}
          </li>;
        })}
      </ul>
    </details>
  );
}
