import SavedTranscriptImport from "./SavedTranscriptImport";
import { useEffect, useMemo, useState } from "react";
import { hitToClip, searchEpisodes, type Hit } from "../lib/search";
import {
  listEpisodes,
  deleteEpisode,
  deleteAllEpisodes,
  dropAllAudio,
  formatDate,
  formatDuration,
  totalAudioBytes,
  type EpisodeRecord,
} from "../lib/history";
import ResultView from "./ResultView";
import {
  backupFileName,
  buildBackup,
  lastBackupAt,
  markBackedUp,
  parseBackup,
  restoreBackup,
  unsavedSince,
} from "../lib/backup";
import type { PromptConfig } from "../lib/prompt";

interface Props {
  active?: boolean;
  onChooseTitle: (id: string, title: string) => void;
  onEditMeta: (id: string, patch: Partial<EpisodeRecord["meta"]>) => void;
  /** 過去回の出演者をあとから足す・直す。 */
  onCastEdit: (id: string, cast: string) => void;
  showName: string;
  accentColor: string;
  /** 控えから設定を戻したときに、動いているアプリへ反映するため。 */
  onSettingsRestored: () => void;
  /** 過去回をショート編集する際の番組設定。 */
  promptConfig: PromptConfig;
  apiKey: string;
  model: string;
  captionModel?: string;
  onModelChanged: (model: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

const WHERE_LABEL: Record<string, string> = {
  title: "タイトル",
  chapter: "チャプター",
  notes: "説明・要約",
  transcript: "書き起こし",
};

const fmtTime = (sec: number) =>
  `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

export default function HistoryPanel({
  active = true,
  onChooseTitle,
  onEditMeta,
  onCastEdit,
  onSettingsRestored,
  showName,
  accentColor,
  promptConfig,
  apiKey,
  model,
  captionModel,
  onModelChanged,
}: Props) {
  const [records, setRecords] = useState<EpisodeRecord[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [openAudioUrl, setOpenAudioUrl] = useState<{ blob: Blob; url: string }>();
  const [backupNote, setBackupNote] = useState("");
  const [backedUpAt, setBackedUpAt] = useState<number | null>(() => lastBackupAt());
  const [confirming, setConfirming] = useState<"all" | "audio" | null>(null);
  /**
   * 消そうとしている1件。
   *
   * 行の 🗑 は、開くための行のすぐ隣にある小さな的で、押すと**その場で
   * 消えていた**。全部消すほうには確認があるのに、押し間違えやすい
   * こちらには無かった。控えを取っていなければ戻せない。
   */
  const [removing, setRemoving] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  /** 検索から開いた場面。その回の切り抜き候補の先頭に差し込む。 */
  const [picked, setPicked] = useState<Hit | null>(null);

  const refresh = () => listEpisodes().then(setRecords);

  useEffect(() => {
    refresh();
  }, []);

  const openAudio = records?.find(record => record.id === openId)?.audio;
  useEffect(() => {
    if (!openAudio) {
      setOpenAudioUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(openAudio);
    setOpenAudioUrl({ blob: openAudio, url });
    return () => URL.revokeObjectURL(url);
  }, [openAudio]);

  // フックは早期 return より前に置く(React のフックの規則)
  const found = useMemo(
    () => (records ? searchEpisodes(records, query) : null),
    [records, query],
  );

  const remove = async (id: string) => {
    setRemoving(null);
    await deleteEpisode(id);
    if (openId === id) setOpenId(null);
    refresh();
  };

  if (records === null) {
    return <div className="card muted">履歴を読み込み中…</div>;
  }
  /** 履歴を1つのファイルにして持ち出す。 */
  const exportBackup = async () => {
    setBackupNote("");
    try {
      const backup = await buildBackup(records);
      const blob = new Blob([JSON.stringify(backup, null, 1)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = backupFileName();
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      markBackedUp(backup.exportedAt);
      setBackedUpAt(backup.exportedAt);
      setBackupNote(
        `${backup.episodes.length}件と設定を書き出しました(${a.download})。` +
          `APIキーは入っていません。`,
      );
    } catch (e) {
      setBackupNote(`⚠️ 書き出せませんでした: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** 控えを読み込んで履歴に入れる。 */
  const importBackup = async (file: File) => {
    setBackupNote("");
    try {
      const backup = parseBackup(await file.text());
      const r = await restoreBackup(backup);
      const parts = [
        r.added > 0 && `${r.added}件を追加`,
        r.updated > 0 && `${r.updated}件を更新`,
        r.skipped > 0 && `${r.skipped}件はこちらが新しいのでそのまま`,
        r.settings === "restored" && "設定も戻しました(APIキーはこの端末のまま)",
        r.settings === "kept-newer" && "設定はこちらが新しいのでそのまま",
      ].filter(Boolean);
      setBackupNote(parts.length > 0 ? `✓ ${parts.join(" / ")}` : "✓ 変わりはありませんでした");
      if (r.settings === "restored") onSettingsRestored();
      refresh();
    } catch (e) {
      setBackupNote(`⚠️ ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const transcriptRegistration = <details className="card fold">
    <summary>配信済み回を文字起こしから登録</summary>
    <SavedTranscriptImport onRegistered={id => { setOpenId(id); void refresh(); }} />
  </details>;

  // 履歴が空でも「控えを戻す」だけは出す。
  // 端末を替えた直後は必ず空で、**そのときこそ戻したい**
  if (records.length === 0) {
    return (
      <div className="card">
        <h2>履歴</h2>
        {transcriptRegistration}
        <p className="muted">
          まだエピソードがありません。音声を処理すると自動で保存されます。
          <br />
          別の端末で使っていた場合は、書き出しておいた控えをここから戻せます
          (番組名や番組の背景などの<strong>設定も一緒に戻ります</strong>)。
        </p>
        <label className="restore-pick">
          <input
            type="file"
            accept="application/json,.json"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void importBackup(f);
            }}
          />
          <span>⬆️ 控えを読み込む</span>
        </label>
        {backupNote && <p className="muted">{backupNote}</p>}
      </div>
    );
  }

  const openHit = (hit: Hit) => {
    setPicked(hit);
    setOpenId(hit.episodeId);
    // 開いた回まで送る。一覧の下のほうにあると気づけない
    setTimeout(() => {
      document.getElementById(`ep-${hit.episodeId}`)?.scrollIntoView({ behavior: "smooth" });
    }, 50);
  };

  const pendingBackup = unsavedSince(records, backedUpAt);
  const audioBytes = totalAudioBytes(records);
  const withAudio = records.filter((r) => r.audio).length;

  return (
    <>
      <div className="card">
        <h2>履歴({records.length}件)</h2>
        {transcriptRegistration}
        <p className="muted">
          この端末にのみ保存されます。音声は直近5件まで保持し、それ以前は本文だけが残ります。
          {audioBytes > 0 && ` 現在 ${withAudio}件の音声で ${formatBytes(audioBytes)} を使用中。`}
        </p>

        {confirming === null ? (
          <div className="row-buttons">
            {audioBytes > 0 && (
              <button onClick={() => setConfirming("audio")}>🎵 音声だけ全部消す</button>
            )}
            <button className="danger" onClick={() => setConfirming("all")}>
              🗑 履歴を全部消す
            </button>
          </div>
        ) : (
          <div className="confirm">
            <p>
              {confirming === "audio"
                ? `${withAudio}件の音声(${formatBytes(audioBytes)})を削除します。タイトルや説明文は残ります。`
                : `${records.length}件の履歴をすべて削除します。この操作は取り消せません。`}
            </p>
            <div className="row-buttons">
              <button onClick={() => setConfirming(null)}>やめる</button>
              <button
                className="danger"
                onClick={async () => {
                  if (confirming === "audio") await dropAllAudio();
                  else await deleteAllEpisodes();
                  setOpenId(null);
                  setConfirming(null);
                  refresh();
                }}
              >
                削除する
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="card">
        <h2>💾 控えを取る / 戻す</h2>
        <p className="muted">
          履歴はこの端末の中だけにあります。端末を替えたり、閲覧履歴を消したりすると
          <strong>全部消えます</strong>。書き出しておけば、別の端末でも戻せます。
          <br />
          入るのはタイトル・説明文・チャプター・書き起こし・出演者と、
          <strong>番組の設定</strong>(番組名・番組の背景・想定している聴き手・よく出る言葉・
          トーンなど)です。どれも<strong>作り直せないもの</strong>です。
          <br />
          音声は入りません(元の録音から作り直せるうえ、数百MBになるため)。
          <strong>APIキーも入りません</strong>(控えを人に渡しても鍵は渡りません)。
        </p>
        {/* 控えは「取っていなければ意味が無い」もの。覚えている前提にしない */}
        <p className={pendingBackup > 0 ? "backup-due" : "muted"}>
          {backedUpAt === null
            ? `まだ一度も書き出していません(${records.length}件が この端末にしかありません)`
            : pendingBackup > 0
              ? `前回の控え(${formatDate(backedUpAt)})のあと、${pendingBackup}件ぶん増減しています`
              : `前回の控え: ${formatDate(backedUpAt)}(そのあとの変更はありません)`}
        </p>
        <div className="row-buttons">
          <button onClick={exportBackup} disabled={records.length === 0}>
            ⬇️ 控えを書き出す
          </button>
          <label className="restore-pick">
            <input
              type="file"
              accept="application/json,.json"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void importBackup(f);
              }}
            />
            <span>⬆️ 控えを読み込む</span>
          </label>
        </div>
        {backupNote && <p className="muted">{backupNote}</p>}
      </div>

      <div className="card">
        <h2>🔎 過去の回から探す</h2>
        <p className="muted">
          言葉で探すと、その場面の位置まで出ます。そのまま切り抜きの候補にできます。
          {found && found.totalEpisodes > 0 && (
            <>
              <br />
              全{found.totalEpisodes}回のうち<strong>{found.searchableEpisodes}回</strong>
              に書き起こしがあり、場面の位置まで引けます
              {found.searchableEpisodes < found.totalEpisodes &&
                "(残りはタイトル・チャプター・要約から探します)"}
              。
            </>
          )}
        </p>
        <input
          type="text"
          value={query}
          placeholder="例: ねぎ塩 / ジャガイモ / 失敗談"
          onChange={(e) => setQuery(e.target.value)}
        />
        <p className="muted" style={{ marginTop: 6 }}>
          カタカナとひらがな、全角と半角は同じものとして探します。ただし
          <strong>漢字とかなは別</strong>です(「ねぎ塩」と「ねぎしお」は別の語として扱います)。
          見つからないときは書き方を変えてみてください。空白で区切ると、その全部を含む文だけ出します。
        </p>

        {query.trim() && found && (
          found.hits.length === 0 ? (
            <p className="muted">見つかりませんでした。</p>
          ) : (
            <>
              <p className="muted">{found.hits.length}件</p>
              {found.hits.map((h, i) => (
                <div
                  key={`${h.episodeId}-${i}`}
                  className="hit"
                  onClick={() => openHit(h)}
                >
                  <div className="hit-text">{h.speaker ? `${h.speaker}: ` : ""}{h.text}</div>
                  <div className="muted">
                    {h.episodeTitle} ・ {formatDate(h.createdAt)}
                    {h.atSec !== null && ` ・ ${fmtTime(h.atSec)}`}
                    {h.where !== "transcript" && ` ・ ${WHERE_LABEL[h.where]}`}
                    {h.atSec !== null && !h.hasAudio && " ・ 音声は削除済み"}
                  </div>
                </div>
              ))}
            </>
          )
        )}
      </div>

      {records.map((r) => {
        const isOpen = openId === r.id;
        // 検索から開いた場面は、その回の切り抜き候補の先頭に置く
        const hit = picked && picked.episodeId === r.id && picked.atSec !== null ? picked : null;
        const meta = hit
          ? { ...r.meta, clips: [hitToClip(hit), ...(r.meta.clips ?? [])] }
          : r.meta;
        return (
          <div className="card" key={r.id} id={`ep-${r.id}`}>
            <div className="history-head">
              <div className="history-main" onClick={() => setOpenId(isOpen ? null : r.id)}>
                <div className="history-title">{r.chosenTitle || r.meta.titles[0]}</div>
                <div className="muted">
                  {formatDate(r.createdAt)} ・ {formatDuration(r.durationSec)}
                  {r.removedSec > 0 && ` ・ 無音カット ${Math.round(r.removedSec)}秒`}
                  {r.audio ? ` ・ ${formatBytes(r.audio.size)}` : " ・ 音声は削除済み"}
                </div>
              </div>
              {/* 開かなくても消せるよう、行に削除ボタンを置く */}
              <button
                className="icon-btn"
                aria-label={`${r.chosenTitle || r.meta.titles[0]} を削除`}
                onClick={() => setRemoving(removing === r.id ? null : r.id)}
              >
                🗑
              </button>
              <span className="chevron" onClick={() => setOpenId(isOpen ? null : r.id)}>
                {isOpen ? "▲" : "▼"}
              </span>
            </div>

            {removing === r.id && (
              <div className="confirm">
                <p>
                  「{r.chosenTitle || r.meta.titles[0]}」を削除します。
                  {r.audio ? "音声も一緒に消えます。" : ""}
                  控えを取っていなければ<strong>戻せません</strong>。
                </p>
                <div className="row-buttons">
                  <button onClick={() => setRemoving(null)}>やめる</button>
                  <button className="danger" onClick={() => remove(r.id)}>
                    削除する
                  </button>
                </div>
              </div>
            )}

            {isOpen && (
              <ResultView
                meta={meta}
                musicActive={active}
                chosenTitle={r.chosenTitle}
                onChooseTitle={(title) => {
                  onChooseTitle(r.id, title);
                  setRecords((prev) =>
                    prev?.map((x) => (x.id === r.id ? { ...x, chosenTitle: title } : x)) ?? prev,
                  );
                }}
                audioUrl={openAudioUrl?.blob === r.audio ? openAudioUrl?.url : undefined}
                shortsSource={r.audio}
                shortsEpisodeId={r.id}
                shortsSourceRevision={r.sourceRevision}
                shortsTranscriptRevision={r.transcriptRevision}
                shortsUploaded={r.uploaded}
                shortsDuration={r.durationSec}
                fileName={r.originalAudio ? r.fileName : r.fileName.replace(/\.[a-z0-9]+$/i, ".mp3")}
                originalAudio={r.originalAudio}
                showName={showName}
                accentColor={accentColor}
                promptConfig={promptConfig}
                apiKey={apiKey}
                model={model}
                captionModel={captionModel}
                onModelChanged={onModelChanged}
                transcript={r.transcript}
                onEdit={(patch) => {
                  onEditMeta(r.id, patch);
                  setRecords((prev) =>
                    prev?.map((x) => (x.id === r.id ? { ...x, meta: { ...x.meta, ...patch } } : x)) ??
                    prev,
                  );
                }}
                cast={r.cast ?? ""}
                onCastChange={(next) => {
                  onCastEdit(r.id, next.trim());
                  setRecords((prev) =>
                    prev?.map((x) => (x.id === r.id ? { ...x, cast: next.trim() || undefined } : x)) ??
                    prev,
                  );
                }}
              />
            )}
          </div>
        );
      })}
    </>
  );
}
