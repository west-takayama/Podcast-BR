import { useCallback, useEffect, useRef, useState } from "react";
import { useDriveConnection } from "./DriveConnection";
import { chooseDriveItem } from "../lib/driveOAuth";
import { attachSavedTranscript, registerTranscriptEpisode, type EpisodeRecord } from "../lib/history";
import { findSavedTranscript, parseSavedTranscript, transcriptGuid } from "../lib/savedTranscript";

export default function SavedTranscriptImport({ episode, onRegistered }: {
  episode?: EpisodeRecord;
  onRegistered?: (id: string) => void;
}) {
  const { connection, config, openSettings } = useDriveConnection();
  const [guid, setGuid] = useState(episode?.publishedGuid ?? "");
  const [duration, setDuration] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const job = useRef<AbortController>();
  const attempted = useRef<string>();
  const token = connection && connection.expiresAt > Date.now() ? connection.token : undefined;

  useEffect(() => () => job.current?.abort(), []);
  const load = useCallback(async (pick: boolean) => {
    const id = transcriptGuid(guid);
    const match = /^(\d{1,4}):([0-5]\d)$/.exec(duration.trim());
    const seconds = episode?.durationSec ?? (match ? Number(match[1]) * 60 + Number(match[2]) : 0);
    if (!id || !seconds || !token || job.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    job.current = controller;
    setBusy(true);
    setNotice("");
    try {
      const fileId = pick ? await chooseDriveItem(config, token, signal, {
        folder: false, mimeTypes: "text/plain", query: `${id}.txt`, title: "GUIDが一致する文字起こしTXTを選択",
      }) : undefined;
      const body = await findSavedTranscript(id, token, signal, fileId);
      signal.throwIfAborted();
      if (!body) {
        setNotice("アクセスできるファイルが見つかりません。初回はDriveで文字起こしファイルを選択してください。");
        return;
      }
      const transcript = parseSavedTranscript(body, id, seconds);
      if (episode) await attachSavedTranscript(episode, id, transcript);
      else {
        const title = /^タイトル[:：][ \t]*(.+)$/m.exec(body)?.[1].trim();
        if (!title) throw new Error("文字起こしにエピソードタイトルがありません。");
        onRegistered?.(await registerTranscriptEpisode(id, title, seconds, transcript));
      }
      if (!signal.aborted) setNotice("保存済み全文を取得しました。");
    } catch (issue) {
      if (!signal.aborted) setNotice(issue instanceof Error ? issue.message : "文字起こしを取得できませんでした。");
    } finally {
      job.current = undefined;
      if (!signal.aborted) setBusy(false);
    }
  }, [config, duration, episode, guid, onRegistered, token]);

  useEffect(() => {
    if (!token || !episode?.publishedGuid || attempted.current === episode.publishedGuid) return;
    const timer = setTimeout(() => {
      attempted.current = episode.publishedGuid;
      void load(false);
    }, 0);
    return () => clearTimeout(timer);
  }, [episode?.publishedGuid, load, token]);

  return <fieldset disabled={busy}>
    <legend>Driveの保存済み全文</legend>
    <label>配信エピソードGUID<input value={guid} readOnly={!!episode?.publishedGuid} maxLength={36}
      autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={e => setGuid(e.target.value)} /></label>
    {!episode && <label>音源時間（分:秒）<input value={duration} placeholder="例 40:40"
      maxLength={7} onChange={e => setDuration(e.target.value)} /></label>}
    <p className="muted">P27-3の文字起こしは未校正で、話者情報がありません。引用や公開利用の前に原音と照合してください。</p>
    <div className="row-buttons">
      {token ? <>
        <button type="button" disabled={!transcriptGuid(guid) || (!episode && !/^\d{1,4}:[0-5]\d$/.test(duration.trim()))}
          onClick={() => void load(false)}>GUIDで取得</button>
        <button type="button" disabled={!transcriptGuid(guid) || (!episode && !/^\d{1,4}:[0-5]\d$/.test(duration.trim()))}
          onClick={() => void load(true)}>Driveでファイルを選択</button>
      </> : <button type="button" onClick={openSettings}>設定でGoogle Driveに接続</button>}
    </div>
    <p role="status">{busy ? "保存済み全文を確認しています…" : notice}</p>
  </fieldset>;
}
