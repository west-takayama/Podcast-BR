import MusicStudio from "../modules/music/MusicStudio";
import CopyButton from "./CopyButton";
import EpisodePhoto from "./EpisodePhoto";
import ClipStudio from "./ClipStudio";
import { useEffect, useState } from "react";
import { transcriptToText, type EpisodeMeta, type TranscriptSegment, type UploadedAudio } from "../lib/gemini";
import type { AudioReport } from "../App";
import type { Finding } from "../lib/audio/diagnostics";
import { CEILING_DBFS } from "../lib/audio/limiter";
import { castLine, withCast } from "../lib/cast";
import { formatChapters, parseChapters } from "../lib/chapters";
import { readId3Summary, type Id3Summary } from "../lib/id3";
import { DEFAULT_SETTINGS } from "../lib/settings";
import type { PromptConfig } from "../lib/prompt";

interface Props {
  meta: EpisodeMeta;
  musicActive?: boolean;
  onDisplayed?: () => void;
  chosenTitle: string;
  onChooseTitle: (title: string) => void;
  audioUrl?: string;
  shortsSource?: Blob;
  shortsEpisodeId?: string;
  shortsSourceRevision?: string;
  shortsTranscriptRevision?: string;
  shortsUploaded?: UploadedAudio | null;
  shortsDuration?: number;
  originalAudio?: boolean;
  fileName?: string;
  showName: string;
  accentColor: string;
  audioReport?: AudioReport | null;
  chapterNote?: string;
  transcript?: TranscriptSegment[] | null;
  /** 48時間以内なら音声を送り直さずに作り直せる。 */
  canReuseAudio?: boolean;
  busyText?: string;
  onRegenerate?: () => void;
  onMakeTranscript?: () => void;
  onEdit?: (patch: Partial<EpisodeMeta>) => void;
  /** 写真が入れ替わったことを親へ知らせる。カバーを付け直すために使う。 */
  onBackgroundChange?: () => void;
  /** 今回の出演者。説明文の頭に出す。 */
  cast?: string;
  onCastChange?: (next: string) => void;
  /** 履歴・旧制作のショート動画で使用する番組設定。 */
  promptConfig?: PromptConfig;
  /** 履歴・旧制作のショート動画の候補や字幕を生成する設定。 */
  apiKey?: string;
  model?: string;
  captionModel?: string;
  onModelChanged?: (model: string) => void;
}

/** 投稿前の手直しをその場でできるようにする。編集は履歴にも残る。 */
function EditableBlock({
  title,
  value,
  onChange,
  rows = 6,
  copyText,
  prefix,
  note,
}: {
  title: string;
  value: string;
  onChange?: (next: string) => void;
  rows?: number;
  /** コピーされる文。表示と違う場合に指定する(出演者の行を足すときなど)。 */
  copyText?: string;
  /** 本文の前に、編集できない行として見せるもの。 */
  prefix?: string;
  /** 下に添える一言。 */
  note?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  return (
    <div className="result-block">
      <div className="result-head">
        <h2>{title}</h2>
        <div className="head-actions">
          {onChange &&
            (editing ? (
              <>
                <button
                  className="copy-btn"
                  onClick={() => {
                    onChange(draft);
                    setEditing(false);
                  }}
                >
                  保存
                </button>
                <button
                  className="copy-btn"
                  onClick={() => {
                    setDraft(value);
                    setEditing(false);
                  }}
                >
                  取消
                </button>
              </>
            ) : (
              <button className="copy-btn" onClick={() => setEditing(true)}>
                ✎ 編集
              </button>
            ))}
          <CopyButton text={copyText ?? value} />
        </div>
      </div>
      {prefix && <div className="result-body cast-line">{prefix}</div>}
      {editing ? (
        <textarea rows={rows} value={draft} onChange={(e) => setDraft(e.target.value)} />
      ) : (
        <div className="result-body">{value}</div>
      )}
      {note && <p className="muted">{note}</p>}
    </div>
  );
}

/**
 * 今回の出演者。あとから足したり直したりできるようにする。
 *
 * 変換の前に打ち忘れても、ここで足せば説明文の頭に入る。
 * 打ち忘れのために数分かけた変換をやり直させない。
 */
function CastBlock({ cast, onChange }: { cast: string; onChange?: (next: string) => void }) {
  const [draft, setDraft] = useState(cast);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!editing) setDraft(cast);
  }, [cast, editing]);

  const line = castLine(cast);

  if (!onChange) return line ? null : null;

  return (
    <div className="result-block">
      <div className="result-head">
        <h2>🎤 今回の出演者</h2>
        <div className="head-actions">
          {editing ? (
            <>
              <button
                className="copy-btn"
                onClick={() => {
                  onChange(draft);
                  setEditing(false);
                }}
              >
                保存
              </button>
              <button
                className="copy-btn"
                onClick={() => {
                  setDraft(cast);
                  setEditing(false);
                }}
              >
                取消
              </button>
            </>
          ) : (
            <button className="copy-btn" onClick={() => setEditing(true)}>
              ✎ {line ? "編集" : "入力"}
            </button>
          )}
        </div>
      </div>
      {editing ? (
        <input
          type="text"
          value={draft}
          placeholder="例: たかやま・にし、ゲスト 山田さん"
          onChange={(e) => setDraft(e.target.value)}
        />
      ) : (
        <div className="result-body">
          {line || <span className="muted">未入力(入れると説明文の頭に「出演: …」が入ります)</span>}
        </div>
      )}
      <p className="muted" style={{ marginTop: 6 }}>
        下の説明文とまとめて貼り付けの<strong>いちばん上</strong>に入ります。
        Spotify の一覧では再生前にここが見えるので、今回誰の回かが伝わります。
      </p>
    </div>
  );
}

/**
 * 書き出した MP3 に**実際に**入っているものを読み返して見せる。
 *
 * ここは「画面ではできているのにファイルは空」がいちばん起こりやすく、
 * しかも出すまで気づけない場所だった(カバーの描画に失敗するとタグが
 * 丸ごと落ちる不具合が実際にあった)。約束ではなく、出来上がった物を
 * 読んだ結果を出す。
 */
function Id3Readback({ url }: { url: string }) {
  const [got, setGot] = useState<Id3Summary | null>(null);
  const [size, setSize] = useState(0);

  useEffect(() => {
    let alive = true;
    setGot(null);
    (async () => {
      try {
        const blob = await (await fetch(url)).blob();
        // 60分の回は数十MBある。**頭だけ読む**。タグの長さは先頭10バイトに書いてある
        const head = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
        const declared =
          head.length === 10
            ? 10 +
              (((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) |
                ((head[8] & 0x7f) << 7) | (head[9] & 0x7f))
            : 10;
        const front = await blob.slice(0, Math.min(Math.max(declared, 10), blob.size)).arrayBuffer();
        if (!alive) return;
        setGot(readId3Summary(new Uint8Array(front)));
        setSize(blob.size);
      } catch {
        // 読み返せなくても音声そのものは使える
      }
    })();
    return () => {
      alive = false;
    };
  }, [url]);

  if (!got) return null;
  const mb = size > 0 ? `${(size / 1024 / 1024).toFixed(1)} MB` : "";

  if (!got.tagged) {
    return (
      <p className="muted">
        ⚠️ このファイルにタイトル・チャプター・カバーが入っていません。
        画面の内容をどれか編集すると付け直します。{mb && ` (${mb})`}
      </p>
    );
  }
  return (
    <p className="muted">
      ✓ ファイルの中身: 「{got.title || "題名なし"}」
      {got.showName && ` / ${got.showName}`}
      {got.chapterCount > 0 ? ` / チャプター${got.chapterCount}件` : " / チャプターなし"}
      {got.artworkBytes > 0
        ? ` / カバーあり(${Math.round(got.artworkBytes / 1024)} KB)`
        : " / カバーなし"}
      {mb && ` / ${mb}`}
    </p>
  );
}

/** 全文書き起こし。長いので折りたたんでおく。 */
function TranscriptSection({
  transcript,
  canReuseAudio,
  busy,
  onMake,
}: {
  transcript?: TranscriptSegment[] | null;
  canReuseAudio?: boolean;
  busy: boolean;
  onMake?: () => void;
}) {
  const [open, setOpen] = useState(false);

  if (!transcript) {
    if (!canReuseAudio || !onMake) return null;
    return (
      <div className="card">
        <h2>📝 全文書き起こし</h2>
        <p className="muted">
          検索対策・アクセシビリティ・引用探しに使えます。メタデータとは別の呼び出しなので、必要なときだけ作成してください。
        </p>
        <button onClick={onMake} disabled={busy}>
          {busy ? "作成中…" : "書き起こしを作る"}
        </button>
      </div>
    );
  }

  const full = transcriptToText(transcript);
  const speakers = [...new Set(transcript.map((s) => s.speaker).filter(Boolean))];

  return (
    <div className="card">
      <div className="result-head">
        <h2>📝 全文書き起こし</h2>
        <CopyButton text={full} label="全文コピー" />
      </div>
      <p className="muted">
        {transcript.length}件の発言
        {speakers.length > 0 && ` ・ 話者 ${speakers.join(" / ")}`} ・{" "}
        {full.length.toLocaleString()}文字
      </p>
      <button onClick={() => setOpen((v) => !v)}>{open ? "閉じる" : "本文を表示"}</button>
      {open && (
        <div className="transcript">
          {transcript.map((seg, i) => (
            <div className="transcript-seg" key={i}>
              <div className="muted">
                {[seg.time, seg.speaker].filter(Boolean).join(" ")}
              </div>
              <div>{seg.text}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Block({
  title,
  copyText,
  children,
}: {
  title: string;
  copyText?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="result-block">
      <div className="result-head">
        <h2>{title}</h2>
        {copyText && <CopyButton text={copyText} />}
      </div>
      {children}
    </div>
  );
}

const SEVERITY_LABEL = {
  critical: { icon: "⛔", label: "要対応" },
  warning: { icon: "⚠️", label: "注意" },
  info: { icon: "ℹ️", label: "参考" },
} as const;

/**
 * 収録そのものの問題。次回の設定で直せるものが多いので、事実と助言を並べて示す。
 * 処理は続行しているので、あくまで情報として出す。
 */
function DiagnosticsPanel({ findings }: { findings: Finding[] }) {
  const critical = findings.filter((f) => f.severity === "critical").length;
  return (
    <div className={`card diag${critical > 0 ? " diag-critical" : ""}`}>
      <h2>🔍 収録の診断</h2>
      {findings.map((f, i) => (
        <div className={`finding finding-${f.severity}`} key={i}>
          <div className="finding-head">
            {SEVERITY_LABEL[f.severity].icon} {f.title}
          </div>
          <div className="muted">{f.detail}</div>
          {f.advice && <div className="finding-advice">→ {f.advice}</div>}
        </div>
      ))}
      <p className="muted">
        処理は完了しています。上の内容は次回の収録で改善できる点です。
      </p>
    </div>
  );
}

/** 仕上がりの実測値。音量が基準内に収まったかを確認できるようにする。 */
function AudioSpec({ report }: { report: AudioReport }) {
  const db = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : "—");
  const withinTolerance = Math.abs(report.outputLufs - report.targetLufs) <= 1;
  const limitedSec = report.limitedSamples / report.sampleRate;

  return (
    <div className="card">
      <h2>🎚 音声の仕上がり</h2>
      <dl className="spec">
        <div>
          <dt>音量(ラウドネス)</dt>
          <dd>
            <strong className={withinTolerance ? "ok" : "warn"}>
              {db(report.outputLufs)} LUFS
            </strong>
            <span className="muted">
              {" "}
              目標 {report.targetLufs} ± 1 ・ 元の音源 {db(report.sourceLufs)}
            </span>
          </dd>
        </div>
        <div>
          <dt>ピーク</dt>
          <dd>
            {db(report.peakDbfs)} dBFS
            <span className="muted"> 上限 {CEILING_DBFS}</span>
          </dd>
        </div>
        <div>
          <dt>形式</dt>
          <dd>
            {report.inputFormat} → MP3 {report.bitrate} kbps ・{" "}
            {report.channels === 1 ? "モノラル" : "ステレオ"} ・{" "}
            {(report.sampleRate / 1000).toFixed(1)} kHz
          </dd>
        </div>
        {report.tracks && report.tracks.length > 1 && (
          <div>
            <dt>人ごとの音量合わせ</dt>
            <dd>
              {report.tracks.map((t, i) => (
                <div key={i}>
                  {t.name}
                  <span className="muted">
                    {" "}
                    {Number.isFinite(t.lufs) ? `${t.lufs.toFixed(1)} LUFS` : "測れず"} →{" "}
                    {t.gainDb >= 0 ? "+" : ""}
                    {t.gainDb.toFixed(1)}dB
                  </span>
                </div>
              ))}
            </dd>
          </div>
        )}
        {report.removedSec > 0 && (
          <div>
            <dt>無音カット</dt>
            <dd>{Math.round(report.removedSec)} 秒を短縮</dd>
          </div>
        )}
        {limitedSec > 0.01 && (
          <div>
            <dt>リミッター</dt>
            <dd>{limitedSec.toFixed(1)} 秒ぶんのピークを抑制</dd>
          </div>
        )}
      </dl>
      <p className="muted">
        Apple Podcasts の基準(ステレオ -16 / モノラル -19 LUFS、許容 ±1dB)に合わせています。
        {!withinTolerance &&
          " 目標から外れているのは、リミッターが強く働いたか元音源の音量差が大きい場合です。"}
      </p>
    </div>
  );
}

export default function ResultView({
  meta,
  onDisplayed,
  musicActive = true,
  chosenTitle,
  onChooseTitle,
  audioUrl,
  shortsSource,
  shortsEpisodeId,
  shortsSourceRevision,
  shortsTranscriptRevision,
  shortsUploaded,
  shortsDuration,
  originalAudio = false,
  fileName,
  showName,
  accentColor,
  audioReport,
  chapterNote,
  transcript,
  canReuseAudio,
  busyText,
  onRegenerate,
  onMakeTranscript,
  onEdit,
  onBackgroundChange,
  cast = "",
  onCastChange,
  promptConfig,
  apiKey,
  model,
  captionModel,
  onModelChanged,
}: Props) {
  // 取り込んだ写真は切り抜き動画と MP3 のカバーで共有する。
  // ここで持たないと、同じ写真を2回読み込ませることになる
  const [background, setBackground] = useState<ImageBitmap | null>(null);
  const [chapterWarning, setChapterWarning] = useState("");
  useEffect(() => {
    if (!onDisplayed) return;
    const frame = requestAnimationFrame(onDisplayed);
    return () => cancelAnimationFrame(frame);
  }, [meta, onDisplayed]);
  const chapterText = formatChapters(meta.chapters);
  // 出演者は説明文の頭に必ず置く。再生を押す前に見えるのはここだけなので、
  // AI の書きぶりに任せず、貼り付ける文そのものに入れる
  const describedWithCast = withCast(meta.description, cast);
  // Creators の説明欄に一度で貼れるよう、説明文・チャプター・タグを1つにまとめる
  const fullDescription = [
    describedWithCast,
    chapterText && `\n【チャプター】\n${chapterText}`,
    meta.hashtags.length > 0 && `\n${meta.hashtags.join(" ")}`,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <>
      <div className="card">
        <Block title="タイトル案">
          {meta.titles.map((t) => (
            <div
              key={t}
              className={`title-option${chosenTitle === t ? " chosen" : ""}`}
              onClick={() => onChooseTitle(t)}
            >
              <span>
                {chosenTitle === t && "★ "}
                {t}
              </span>
              <CopyButton text={t} />
            </div>
          ))}
          <p className="muted">タップで採用タイトルを選ぶと履歴に残ります。</p>
        </Block>

        <CastBlock cast={cast} onChange={onCastChange} />

        <EditableBlock
          title="説明文"
          value={meta.description}
          onChange={onEdit ? (v) => onEdit({ description: v }) : undefined}
          rows={8}
          copyText={describedWithCast}
          prefix={castLine(cast)}
        />

        <Block title="説明欄まとめて貼り付け" copyText={fullDescription}>
          <p className="muted">説明文 + チャプター + ハッシュタグを1つにまとめたものです。</p>
        </Block>

        {meta.showNotes && (
          <EditableBlock
            title="ショーノート"
            value={meta.showNotes}
            onChange={onEdit ? (v) => onEdit({ showNotes: v }) : undefined}
          />
        )}

        {meta.chapters.length > 0 && (
          <EditableBlock
            title="チャプター"
            value={chapterText}
            rows={Math.min(12, meta.chapters.length + 1)}
            onChange={
              onEdit
                ? (next) => {
                    // 読める行だけ拾う。打ち間違いで全部消えないように
                    const { chapters, dropped } = parseChapters(next);
                    if (chapters.length > 0) onEdit({ chapters });
                    setChapterWarning(
                      dropped.length > 0
                        ? `「${dropped[0]}」は読み取れませんでした(「00:00 見出し」の形にしてください)`
                        : "",
                    );
                  }
                : undefined
            }
            note={
              chapterWarning
                ? `⚠️ ${chapterWarning}`
                : chapterNote
                  ? `✓ ${chapterNote}`
                  : originalAudio ? "「00:00 見出し」の形で直せます。音声ファイルは変更しません。" : "「00:00 見出し」の形で直せます。"
            }
          />
        )}

        {meta.hashtags.length > 0 && (
          <Block title="ハッシュタグ" copyText={meta.hashtags.join(" ")}>
            <div className="result-body">{meta.hashtags.join(" ")}</div>
          </Block>
        )}

        {meta.keywords.length > 0 && (
          <Block title="検索キーワード" copyText={meta.keywords.join(", ")}>
            <div className="result-body">{meta.keywords.join(", ")}</div>
          </Block>
        )}

        {meta.transcriptSummary && (
          <Block title="内容サマリー" copyText={meta.transcriptSummary}>
            <div className="result-body">{meta.transcriptSummary}</div>
          </Block>
        )}
      </div>

      {audioUrl && (
        <div className="card">
          <h2>✅ 投稿素材が完成しました</h2>
          <p className="muted">
            Spotify for Creators アプリで新規エピソード作成 → 音声を選択 →
            各項目をコピーして貼り付けてください。
          </p>
          <audio controls src={audioUrl} style={{ width: "100%", marginTop: 8 }} />
          <a className="dl" href={audioUrl} download={fileName ?? "episode.mp3"}>
            ⬇️ {originalAudio ? "元の音声" : "変換済み MP3"}をダウンロード
          </a>
          {originalAudio ? <p className="muted">元音声をそのまま保持しています。整音・タグ付けは行いません。</p> : <Id3Readback url={audioUrl} />}
        </div>
      )}

      {audioReport && audioReport.findings.length > 0 && (
        <DiagnosticsPanel findings={audioReport.findings} />
      )}

      {audioReport && <AudioSpec report={audioReport} />}


      {canReuseAudio && onRegenerate && (
        <div className="card">
          <h2>🔄 文章を作り直す</h2>
          <p className="muted">
            音声を送り直さずに作り直せます(アップロードから48時間以内)。設定でトーンや文字数を変えてから押すと、その設定で作り直します。
          </p>
          <button onClick={onRegenerate} disabled={!!busyText}>
            {busyText || "この音声で作り直す"}
          </button>
        </div>
      )}

      <TranscriptSection
        transcript={transcript}
        canReuseAudio={canReuseAudio}
        busy={!!busyText}
        onMake={onMakeTranscript}
      />

      {musicActive && <MusicStudio key={shortsEpisodeId} episodeId={shortsEpisodeId} apiKey={apiKey} model={model} />}

      <EpisodePhoto
        onChange={(b, restored) => {
          setBackground(b);
          // 読み戻しただけなら MP3 は触らない。開いた瞬間に付け直しが走ってしまう
          if (!restored) onBackgroundChange?.();
        }}
      />

      {(shortsSource || !!meta.clips?.length) && (
        <ClipStudio
          clips={meta.clips ?? []}
          source={shortsSource}
          episodeId={shortsEpisodeId}
          sourceRevision={shortsSourceRevision}
          transcriptRevision={shortsTranscriptRevision}
          transcript={transcript}
          uploaded={shortsUploaded}
          durationSec={shortsDuration}
          originalAudio={originalAudio}
          background={background}
          fileName={fileName || "episode.mp3"}
          settings={{
            ...DEFAULT_SETTINGS,
            apiKey: apiKey ?? "",
            model: model ?? DEFAULT_SETTINGS.model,
            captionModel,
            prompt: { ...(promptConfig ?? DEFAULT_SETTINGS.prompt), showName },
            accentColor,
          }}
          onModelChanged={onModelChanged ?? (() => {})}
          onClipsFound={onEdit ? clips => onEdit({ clips }) : undefined}
        />
      )}

      {meta.social && (
        <div className="card">
          <h2>📣 SNS告知文</h2>
          {meta.social.x && (
            <Block title="X(Twitter)" copyText={meta.social.x}>
              <div className="result-body">{meta.social.x}</div>
            </Block>
          )}
          {meta.social.instagram && (
            <Block title="Instagram" copyText={meta.social.instagram}>
              <div className="result-body">{meta.social.instagram}</div>
            </Block>
          )}
          {meta.social.newsletter && (
            <Block title="メール / ブログ" copyText={meta.social.newsletter}>
              <div className="result-body">{meta.social.newsletter}</div>
            </Block>
          )}
        </div>
      )}
    </>
  );
}
