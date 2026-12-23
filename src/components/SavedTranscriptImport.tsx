import { useCallback, useEffect, useRef, useState } from "react";
import FeedEpisodePicker from "./FeedEpisodePicker";
import type { FeedEpisode } from "../lib/episodeFeed";
import { useDriveConnection } from "./DriveConnection";
import { chooseDriveItem } from "../lib/driveOAuth";
import { attachSavedTranscript, findPublishedEpisode, registerTranscriptEpisode, type EpisodeRecord } from "../lib/history";
import { findSavedTranscript, parseSavedTranscript, SavedTranscriptAccessError, transcriptGuid } from "../lib/savedTranscript";

export default function SavedTranscriptImport({ episode, onRegistered }: {
  episode?: EpisodeRecord;
  onRegistered?: (id: string) => void;
}) {
  const { connection, config, openSettings } = useDriveConnection();
  const [guid, setGuid] = useState(episode?.publishedGuid ?? "");
  const [duration, setDuration] = useState("");
  const [selected, setSelected] = useState<FeedEpisode>();
  const [manual, setManual] = useState(false);
  const [pickerNeeded, setPickerNeeded] = useState(false);
  const match = /^(\d{1,4}):([0-5]\d)$/.exec(duration.trim());
  const id = transcriptGuid(episode?.publishedGuid ?? (manual ? guid : selected?.guid ?? ""));
  const seconds = episode?.durationSec ?? (manual
    ? (match ? Number(match[1]) * 60 + Number(match[2]) : 0)
    : selected?.durationSec ?? 0);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const job = useRef<AbortController>();
  const attempted = useRef<string>();
  const token = connection && connection.expiresAt > Date.now() ? connection.token : undefined;

  useEffect(() => () => job.current?.abort(), []);
  const load = useCallback(async (pick: boolean) => {
    if (!id || !seconds || job.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    job.current = controller;
    setBusy(true);
    setNotice("");
    try {
      const existing = await findPublishedEpisode(id);
      signal.throwIfAborted();
      if (existing && episode && existing.id !== episode.id) {
        setNotice("この配信回は別の制作履歴に登録済みです。履歴から開いてください。");
        return;
      }
      if (existing?.transcript?.length) {
        onRegistered?.(existing.id);
        if (!signal.aborted) setNotice("端末の保存済み全文を使用しました。");
        return;
      }
      if (!token) {
        setNotice("端末に全文がありません。設定でGoogle Driveに接続してください。");
        return;
      }
      if (episode && !manual && selected && Math.abs(selected.durationSec - seconds) > 2) {
        setNotice("選択した配信回と制作履歴の音源時間が一致しません。");
        return;
      }
      const fileId = pick ? await chooseDriveItem(config, token, signal, {
        folder: false, mimeTypes: "text/plain", query: `${id}.txt`, title: "GUIDが一致する文字起こしTXTを選択",
      }) : undefined;
      const body = await findSavedTranscript(id, token, signal, fileId);
      signal.throwIfAborted();
      if (!body) {
        setPickerNeeded(true);
        setNotice("アクセスできるファイルが見つかりません。初回はDriveで文字起こしファイルを選択してください。");
        return;
      }
      const target = episode ?? existing;
      if (target) {
        if (Math.abs(target.durationSec - seconds) > 2) throw new Error("登録済み履歴の音源時間が一致しません。");
        await attachSavedTranscript(target, id, parseSavedTranscript(body, id, target.durationSec));
        if (!episode) onRegistered?.(target.id);
      } else {
        const title = (!manual ? selected?.title : undefined) ?? /^タイトル[:：][ \t]*(.+)$/m.exec(body)?.[1].trim();
        if (!title) throw new Error("文字起こしにエピソードタイトルがありません。");
        onRegistered?.(await registerTranscriptEpisode(id, title, seconds, parseSavedTranscript(body, id, seconds)));
      }
      if (!signal.aborted) setNotice("保存済み全文を取得しました。");
    } catch (issue) {
      if (!signal.aborted) {
        if (issue instanceof SavedTranscriptAccessError) setPickerNeeded(true);
        setNotice(issue instanceof Error && !(issue instanceof TypeError) ? issue.message
          : "文字起こしを取得できませんでした。通信を確認して再試行してください。");
      }
    } finally {
      job.current = undefined;
      if (!signal.aborted) setBusy(false);
    }
  }, [config, episode, id, manual, onRegistered, seconds, selected, token]);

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
    {!episode?.publishedGuid && <>
      <FeedEpisodePicker selected={manual ? undefined : selected} onSelect={row => {
        setSelected(row); setManual(false); setPickerNeeded(false); setNotice("");
      }} />
      <details className="fold">
        <summary>詳細設定</summary>
        <label className="check"><input type="checkbox" checked={manual} onChange={e => {
          setManual(e.target.checked); setPickerNeeded(false); setNotice("");
        }} />GUIDを手入力する</label>
        {manual && <>
          <label>配信エピソードGUID<input value={guid} maxLength={36} autoCapitalize="none"
            autoCorrect="off" spellCheck={false} onChange={e => { setGuid(e.target.value); setPickerNeeded(false); }} /></label>
          {!episode && <label>音源時間（分:秒）<input value={duration} placeholder="例 40:40"
            maxLength={7} onChange={e => setDuration(e.target.value)} /></label>}
        </>}
      </details>
    </>}
    <p className="muted">P27-3の文字起こしは未校正で、話者情報がありません。引用や公開利用の前に原音と照合してください。</p>
    <div className="row-buttons">
      <button type="button" disabled={!id || !seconds} onClick={() => void load(false)}>保存済み全文を取得</button>
      {token && pickerNeeded && <button type="button" disabled={!id || !seconds}
        onClick={() => void load(true)}>Driveでファイルを選択</button>}
      {!token && <button type="button" onClick={openSettings}>設定でGoogle Driveに接続</button>}
    </div>
    <p role="status">{busy ? "保存済み全文を確認しています…" : notice}</p>
  </fieldset>;
}
