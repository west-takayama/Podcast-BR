import { useEffect, useState, type ReactNode } from "react";
import CopyButton from "./CopyButton";
import type { EpisodeMeta } from "../lib/gemini";
import { castLine, withCast } from "../lib/cast";
import { formatChapters, parseChapters } from "../lib/chapters";

export function Block({ title, copyText, children }: { title: string; copyText?: string; children: ReactNode }) {
  return <div className="result-block">
    <div className="result-head"><h2>{title}</h2>{copyText && <CopyButton text={copyText} />}</div>
    {children}
  </div>;
}

/** その場で直せる文章。編集は履歴に残る。copyText は表示と違う文を渡すとき(出演者の行を足すなど)。 */
function Editable({ title, value, onChange, rows = 6, copyText, prefix, note, placeholder }: {
  title: string; value: string; onChange?: (next: string) => void; rows?: number; copyText?: string; prefix?: string; note?: ReactNode; placeholder?: string;
}) {
  const [draft, setDraft] = useState<string>();
  const editing = draft !== undefined;
  return <div className="result-block">
    <div className="result-head">
      <h2>{title}</h2>
      <div className="head-actions">
        {onChange && (editing ? <>
          <button type="button" className="copy-btn" onClick={() => { onChange(draft); setDraft(undefined); }}>保存</button>
          <button type="button" className="copy-btn" onClick={() => setDraft(undefined)}>取消</button>
        </> : <button type="button" className="copy-btn" onClick={() => setDraft(value)}>✎ {value ? "編集" : "入力"}</button>)}
        {value && <CopyButton text={copyText ?? value} />}
      </div>
    </div>
    {prefix && <div className="result-body cast-line">{prefix}</div>}
    {editing ? rows > 1 ? <textarea aria-label={title} rows={rows} value={draft} onChange={event => setDraft(event.target.value)} />
      : <input aria-label={title} type="text" value={draft} placeholder={placeholder} onChange={event => setDraft(event.target.value)} />
      : <div className="result-body">{value || <span className="muted">未入力</span>}</div>}
    {note && <p className="muted">{note}</p>}
  </div>;
}

/** タイトル・紹介文・チャプター。作成画面と履歴で同じものを使う。 */
export default function EpisodeText({ meta, chosenTitle, onChooseTitle, onEdit, cast = "", onCastChange, chapterNote, unverified = [] }: {
  meta: EpisodeMeta;
  chosenTitle: string;
  onChooseTitle: (title: string) => void;
  onEdit?: (patch: Partial<EpisodeMeta>) => void;
  cast?: string;
  onCastChange?: (next: string) => void;
  chapterNote?: string;
  /** 音声の事実に見当たらない表現。 */
  unverified?: string[];
}) {
  const [chapterWarning, setChapterWarning] = useState("");
  useEffect(() => setChapterWarning(""), [meta.chapters]);
  const chapterText = formatChapters(meta.chapters);
  // 出演者は概要欄の頭に必ず置く。再生前に見えるのはここだけなので、AI の書きぶりに任せない
  const described = withCast(meta.description, cast);
  const everything = [described, chapterText && `【チャプター】\n${chapterText}`, meta.hashtags.join(" ")].filter(Boolean).join("\n\n");
  return <section className="card">
    {unverified.length > 0 && <div className="notice" role="note">
      <strong>音声で確認できなかった表現があります。</strong>公開前に確かめてください: {unverified.join("、")}
    </div>}
    <Block title="タイトル案">
      {meta.titles.map(title => <div key={title} className={`title-option${chosenTitle === title ? " chosen" : ""}`}>
        <button type="button" className="title-pick" aria-pressed={chosenTitle === title} onClick={() => onChooseTitle(title)}>{chosenTitle === title && "★ "}{title}</button>
        <CopyButton text={title} />
      </div>)}
    </Block>
    {onEdit && <Editable title="採用タイトル" value={chosenTitle} rows={1} onChange={next => { if (next.trim()) onChooseTitle(next.trim()); }} />}
    {onCastChange && <Editable title="今回の出演者" value={cast} rows={1} placeholder="例: たかやま・にし、ゲスト 山田さん" onChange={onCastChange} note="概要欄のいちばん上に入ります。" />}
    <Editable title="概要欄" value={meta.description} rows={9} copyText={described} prefix={castLine(cast)}
      onChange={onEdit && (description => onEdit({ description }))} />
    {(meta.chapters.length > 0 || onEdit) && <Editable title="チャプター" value={chapterText} rows={Math.min(12, meta.chapters.length + 2)}
      onChange={onEdit && (next => {
        // 読める行だけ拾う。打ち間違いで全部消えないように
        const { chapters, dropped } = parseChapters(next);
        if (chapters.length || !next.trim()) onEdit({ chapters });
        setTimeout(() => setChapterWarning(dropped.length ? `「${dropped[0]}」は読み取れませんでした(「00:00 見出し」の形にしてください)。` : ""));
      })} note={chapterWarning ? `⚠️ ${chapterWarning}` : chapterNote || undefined} />}
    <div className="result-block"><CopyButton text={everything} label="概要欄・チャプター・ハッシュタグをまとめてコピー" /></div>
    {meta.hashtags.length > 0 && <Block title="ハッシュタグ" copyText={meta.hashtags.join(" ")}><div className="result-body">{meta.hashtags.join(" ")}</div></Block>}
    {meta.keywords.length > 0 && <Block title="検索キーワード" copyText={meta.keywords.join(", ")}><div className="result-body">{meta.keywords.join(", ")}</div></Block>}
    {meta.transcriptSummary && <Block title="要約" copyText={meta.transcriptSummary}><div className="result-body">{meta.transcriptSummary}</div></Block>}
    {meta.showNotes && <Editable title="ショーノート" value={meta.showNotes} onChange={onEdit && (showNotes => onEdit({ showNotes }))} />}
  </section>;
}
