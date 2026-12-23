import { useEffect, useId, useMemo, useRef, useState } from "react";
import SavedTranscriptImport from "../../components/SavedTranscriptImport";
import CopyButton from "../../components/CopyButton";
import { generateMusicDraft } from "../../lib/gemini";
import { episodeMusicVersions, getEpisode, saveEpisodeMusic, subscribeEpisodeRevisions, type EpisodeRecord } from "../../lib/history";
import { musicFields, musicId, musicPromptSettings, musicTranscript, type MusicDraft, type MusicSettings, type SavedMusic } from "./music";

const defaults: MusicSettings = { genre: "", direction: "", theme: "" };
const defaultsLabel = "AIにお任せ";
const knownGenres = ["ポップ", "ロック", "フォーク", "ジャズ", "エレクトロニック", "ヒップホップ"];
const directions = ["穏やかで余韻が残る", "軽快で親しみやすい", "力強くドラマチック", "静かで内省的"];
const moods = ["明るい", "ノスタルジック", "温かい", "ミステリアス"];

function Choice({ label, options, value, onChange }: {
  label: string; options: string[]; value: string; onChange: (value: string) => void;
}) {
  return <label>{label}<select aria-label={label} value={value} onChange={e => onChange(e.target.value)}>
    <option value="">{defaultsLabel}</option>
    {options.map(option => <option key={option}>{option}</option>)}
  </select></label>;
}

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
  const [currentVersion, setCurrentVersion] = useState<SavedMusic>();
  const draft = currentVersion?.draft;
  const versions = episodeMusicVersions(episode);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const active = useRef(false);
  const job = useRef<AbortController>();
  const writeLock = useRef(false);
  const draftSource = useRef<{ episode: EpisodeRecord; revision?: string }>();
  const selected = useMemo(() => musicTranscript(episode?.transcript ?? [], episode?.durationSec ?? 0), [episode?.transcript, episode?.durationSec]);

  useEffect(() => {
    active.current = true;
    let current = true;
    const reload = async (initial: boolean) => {
      try {
        const row = episodeId ? await getEpisode(episodeId) : undefined;
        if (!current) return;
        setEpisode(row);
        const latest = episodeMusicVersions(row).slice(-1)[0];
        if (initial && row && latest) {
          draftSource.current = { episode: row, revision: latest.revision };
          setCurrentVersion(latest);
          setSettings(latest.settings);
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

  const persist = async (music: SavedMusic, source: NonNullable<typeof draftSource.current>) => {
    try {
      const saved = await saveEpisodeMusic(source.episode.id, music, {
        musicRevision: source.revision, transcriptRevision: source.episode.transcriptRevision, sourceRevision: source.episode.sourceRevision,
      });
      if (!active.current) return;
      draftSource.current = { episode: source.episode, revision: music.revision };
      setEpisode(row => row ? { ...row, musicVersions: saved } : row);
      setCurrentVersion(music);
      setDirty(false);
      setNotice("制作履歴に保存しました。");
    } catch (issue) {
      if (active.current) setError(issue instanceof Error ? `保存できませんでした。${issue.message} 編集内容はこの画面に残っています。` : "保存できませんでした。もう一度保存するか、コピーしてください。");
    }
  };

  const change = (next: MusicDraft) => {
    setCurrentVersion(value => value ? { ...value, draft: next } : value);
    setDirty(true);
    setNotice("");
  };
  const selectVersion = (version: SavedMusic) => {
    if (!episode) return;
    draftSource.current = { episode, revision: version.revision };
    setCurrentVersion(version);
    setNotice("");
    setError("");
  };
  const generate = async () => {
    if (!episode || !apiKey?.trim() || !model || !selected.segments.length || job.current || writeLock.current || dirty) return;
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
      const snapshot = { episode };
      const music = { id: crypto.randomUUID(), revision: crypto.randomUUID(), draft: next, settings };
      draftSource.current = snapshot;
      setCurrentVersion(music);
      setDirty(true);
      await persist(music, snapshot);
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
    if (!currentVersion || !draftSource.current || job.current || writeLock.current) return;
    writeLock.current = true;
    setBusy(true);
    setError("");
    try { await persist({ ...currentVersion, id: musicId(currentVersion), revision: crypto.randomUUID() }, draftSource.current); }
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
      <fieldset className="music-genres">
        <legend>ジャンル（複数選択可）</legend>
        <p className="muted">すべて空欄ならAIにお任せ。選んだジャンルは組み合わせます。</p>
        <div className="music-options">
          {knownGenres.map(genre => {
            const chosen = settings.genres ?? (settings.genre ? [settings.genre] : []);
            return <label key={genre} className="check"><input type="checkbox" checked={chosen.includes(genre)}
              onChange={e => setSettings({ ...settings, genre: "", genres: e.target.checked ? [...chosen, genre] : chosen.filter(item => item !== genre) })} />{genre}</label>;
          })}
        </div>
        <label>ジャンル（自由入力）<input value={settings.customGenre ?? ""} maxLength={300} placeholder="例：シティポップ＋ボサノバ"
          onChange={e => setSettings({ ...settings, customGenre: e.target.value })} /></label>
      </fieldset>
      <Choice label="曲調" options={directions} value={settings.direction} onChange={direction => setSettings({ ...settings, direction })} />
      <label>曲調（自由入力）<input value={settings.customDirection ?? ""} maxLength={300} onChange={e => setSettings({ ...settings, customDirection: e.target.value })} /></label>
      <Choice label="雰囲気" options={moods} value={settings.mood ?? ""} onChange={mood => setSettings({ ...settings, mood })} />
      <label>雰囲気（自由入力）<input value={settings.customMood ?? ""} maxLength={300} onChange={e => setSettings({ ...settings, customMood: e.target.value })} /></label>
      <label>テーマ（任意）<input value={settings.theme} maxLength={300} onChange={e => setSettings({ ...settings, theme: e.target.value })} /></label>
      <label>自由要望（任意）<textarea rows={3} maxLength={1200} value={settings.requests ?? ""}
        placeholder="例：96 BPM、ピアノとブラシドラム、囁くような歌唱、短い間奏"
        onChange={e => setSettings({ ...settings, requests: e.target.value })} /></label>
    </fieldset>
    {episode && !episode.transcript?.length && <SavedTranscriptImport episode={episode} />}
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
    {versions.length > 0 && <label>保存済み楽曲案（{versions.length}件）
      <select disabled={busy || dirty} value={currentVersion ? musicId(currentVersion) : ""} onChange={event => {
        const version = versions.find(item => musicId(item) === event.target.value);
        if (version) selectVersion(version);
      }}>
        {currentVersion && !versions.some(item => musicId(item) === musicId(currentVersion)) && <option value={musicId(currentVersion)}>未保存の楽曲案</option>}
        {versions.map((item, index) => <option key={musicId(item)} value={musicId(item)}>案 {index + 1} · {item.draft.titles[0] || "タイトル未入力"}</option>)}
      </select>
    </label>}
    {currentVersion && draft && <div key={musicId(currentVersion)}>
      <details>
        <summary>この案の生成条件</summary>
        <p>{musicPromptSettings(currentVersion.settings).genres.join(" × ")} · 曲調 {musicPromptSettings(currentVersion.settings).direction} · 雰囲気 {musicPromptSettings(currentVersion.settings).mood}</p>
        <p>テーマ {musicPromptSettings(currentVersion.settings).theme}</p>
        <p className="result-body">自由要望 {musicPromptSettings(currentVersion.settings).requests}</p>
        <button type="button" disabled={busy} onClick={() => setSettings(currentVersion.settings)}>この案の条件を使う</button>
      </details>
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
    </div>}
  </details>;
}
