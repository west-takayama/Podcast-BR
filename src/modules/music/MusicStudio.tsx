import { useEffect, useId, useMemo, useRef, useState } from "react";
import CopyButton from "../../components/CopyButton";
import { generateMusicDraft } from "../../lib/gemini";
import { getEpisode, saveEpisodeMusic, subscribeEpisodeRevisions, type EpisodeRecord } from "../../lib/history";
import { musicFields, musicTranscript, type MusicDraft, type MusicSettings, type SavedMusic } from "./music";

const defaults: MusicSettings = { genre: "", direction: "", theme: "" };
const defaultsLabel = "AIにお任せ";

function TextField({ label, value, onEdit, limit = 5000, disabled }: {
  label: string; value: string; onEdit: (value: string) => void; limit?: number; disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const id = useId();
  return <section className="music-field">
    <h4><label htmlFor={editing ? id : undefined}>{label}</label></h4>
    {editing ? <textarea id={id} rows={Math.min(10, Math.max(2, value.split("\n").length))} maxLength={limit} value={value}
      disabled={disabled} onChange={event => onEdit(event.target.value)} /> : <div className="result-body">{value}</div>}
    <div className="row-buttons">
      <button type="button" disabled={disabled} onClick={() => setEditing(!editing)}>{editing ? "編集を閉じる" : label + "を編集"}</button>
      <CopyButton text={value} label={label + "をコピー"} />
    </div>
  </section>;
}

export default function MusicStudio({ episodeId, apiKey, model }: { episodeId?: string; apiKey?: string; model?: string }) {
  const [episode, setEpisode] = useState<EpisodeRecord>();
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState(defaults);
  const [draft, setDraft] = useState<MusicDraft>();
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const active = useRef(false);
  const job = useRef<AbortController>();
  const writeLock = useRef(false);
  const draftSource = useRef<EpisodeRecord>();
  const selected = useMemo(() => musicTranscript(episode?.transcript ?? [], episode?.durationSec ?? 0), [episode?.transcript, episode?.durationSec]);

  useEffect(() => {
    active.current = true;
    let current = true;
    const reload = async (initial: boolean) => {
      try {
        const row = episodeId ? await getEpisode(episodeId) : undefined;
        if (!current) return;
        setEpisode(row);
        if (initial && row?.music) {
          draftSource.current = row;
          setDraft(row.music.draft);
          setSettings(row.music.settings);
        }
      } catch {
        if (current) setError("制作履歴を読み込めませんでした。画面を開き直してください。");
      } finally {
        if (current) setReady(true);
      }
    };
    void reload(true);
    const unsubscribe = episodeId ? subscribeEpisodeRevisions(id => {
      if (id === episodeId) void reload(false);
    }) : () => {};
    return () => {
      current = false;
      active.current = false;
      job.current?.abort();
      unsubscribe();
    };
  }, [episodeId]);

  const persist = async (next: MusicDraft, source: EpisodeRecord, preferences: MusicSettings) => {
    const music: SavedMusic = { draft: next, settings: preferences, revision: crypto.randomUUID() };
    try {
      await saveEpisodeMusic(source.id, music, {
        musicRevision: source.music?.revision, transcriptRevision: source.transcriptRevision, sourceRevision: source.sourceRevision,
      });
      if (!active.current) return;
      draftSource.current = { ...source, music };
      setEpisode(row => row ? { ...row, music } : row);
      setDirty(false);
      setNotice("制作履歴に保存しました。");
    } catch (issue) {
      if (active.current) setError(issue instanceof Error ? `保存できませんでした。${issue.message} 編集内容はこの画面に残っています。` : "保存できませんでした。もう一度保存するか、コピーしてください。");
    }
  };

  const change = (next: MusicDraft) => { setDraft(next); setDirty(true); setNotice(""); };
  const changeSettings = (next: MusicSettings) => {
    setSettings(next);
    if (draft) { setDirty(true); setNotice(""); }
  };
  const generate = async () => {
    if (!episode || !apiKey?.trim() || !model || !selected.segments.length || job.current || writeLock.current || dirty) return;
    if (draft && !window.confirm("保存済みの楽曲案を新しい案で更新しますか？")) return;
    const controller = new AbortController();
    job.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await generateMusicDraft({
        episodeId: episode.id, apiKey, model, segments: selected.segments, settings, signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      if (!active.current) return;
      draftSource.current = episode;
      change(next);
      await persist(next, episode, settings);
    } catch (issue) {
      if (active.current) {
        if (controller.signal.aborted) setNotice("生成を中断しました。");
        else setError(issue instanceof Error ? issue.message : "楽曲案を生成できませんでした。");
      }
    } finally {
      job.current = undefined;
      if (active.current) setBusy(false);
    }
  };

  const save = async () => {
    if (!draft || !episode || job.current || writeLock.current) return;
    writeLock.current = true;
    setBusy(true);
    setError("");
    try { await persist(draft, draftSource.current ?? episode, settings); }
    finally {
      writeLock.current = false;
      if (active.current) setBusy(false);
    }
  };

  const reason = !ready ? "制作履歴を確認しています。"
    : !episode ? "この回が制作履歴に保存されると利用できます。"
    : !episode.transcript?.length ? "この回の全文文字起こしが未取得です。保存済みの全文文字起こしが必要です。"
    : !selected.segments.length ? "利用できる時刻付き発言が文字起こしにありません。"
    : !apiKey?.trim() || !model ? "設定からGeminiのAPIキーとモデルを登録してください。" : "";
  return <details className="card fold music-studio">
    <summary>MUSIC STUDIO</summary>
    <fieldset disabled={busy}>
      <legend>楽曲の設定</legend>
      <label>ジャンル<select value={settings.genre} onChange={e => changeSettings({ ...settings, genre: e.target.value })}>
        <option value="">{defaultsLabel}</option>
        {["ポップ", "ロック", "フォーク", "ジャズ", "エレクトロニック", "ヒップホップ"].map(x => <option key={x}>{x}</option>)}
      </select></label>
      <label>楽曲の方向性<select value={settings.direction} onChange={e => changeSettings({ ...settings, direction: e.target.value })}>
        <option value="">{defaultsLabel}</option>
        {["穏やかで余韻が残る", "軽快で親しみやすい", "力強くドラマチック", "静かで内省的"].map(x => <option key={x}>{x}</option>)}
      </select></label>
      <label>テーマ（任意）<input value={settings.theme} maxLength={300} onChange={e => changeSettings({ ...settings, theme: e.target.value })} /></label>
    </fieldset>
    {reason && <p className="muted">{reason}</p>}
    {selected.segments.length > 0 && <p className="muted">生成時は、保存済みの発言テキスト{selected.segments.length}/{selected.total}件をGeminiに送ります。第三者の個人情報や公開できない内容を確認してください。</p>}
    <div className="row-buttons">
      <button type="button" className="primary" disabled={!!reason || busy || dirty} onClick={() => void generate()}>{draft ? "新しい楽曲案を生成" : "楽曲案を生成"}</button>
      {job.current && busy && <button type="button" onClick={() => job.current?.abort()}>生成を中断</button>}
      {dirty && <button type="button" disabled={busy} onClick={() => void save()}>楽曲案を履歴に保存</button>}
      <a href="https://suno.com/create" target="_blank" rel="noopener noreferrer">Sunoを開く</a>
    </div>
    <p role="status">{busy ? "処理中…" : notice || (dirty ? "未保存の変更があります。" : "")}</p>
    {error && <p role="alert">{error}</p>}
    {draft && <>
      {draft.titles.map((title, index) => <TextField key={index} label={`楽曲タイトル案 ${index + 1}`} value={title} limit={180} disabled={busy}
        onEdit={value => change({ ...draft, titles: draft.titles.map((item, i) => i === index ? value : item) })} />)}
      <p>Sunoで歌詞を作る場合は歌詞生成指示文を使います。完成歌詞を使う場合は、日本語歌詞をコピーして貼り付けてください。</p>
      {(Object.entries(musicFields) as [keyof typeof musicFields, string][]).map(([key, label]) =>
        <TextField key={key} label={label} value={draft[key]} disabled={busy} onEdit={value => change({ ...draft, [key]: value })} />)}
      <TextField label="根拠となる会話と時刻（引用メモ）" value={draft.evidenceNote} limit={24_000} disabled={busy}
        onEdit={value => change({ ...draft, evidenceNote: value })} />
      <details>
        <summary>文字起こしから取得した根拠</summary>
        {draft.evidence.map((item, index) => <p key={index}>[{item.time}] {item.text}</p>)}
      </details>
    </>}
  </details>;
}
