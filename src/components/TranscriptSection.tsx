import { useState } from "react";
import CopyButton from "./CopyButton";
import { transcriptStopsAt, transcriptToText, type TranscriptSegment } from "../lib/gemini";
import { formatTimecode } from "../lib/timecode";

/** 全文の文字起こし。長いので閉じておき、必要なときだけ作る。 */
export default function TranscriptSection({ transcript, durationSec, busy, status, onMake }: {
  transcript?: TranscriptSegment[] | null; durationSec?: number; busy?: boolean; status?: string; onMake?: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!transcript?.length) return onMake ? <section className="card">
    <h2>全文の文字起こし</h2>
    <p className="muted">引用探し・検索・楽曲案に使えます。ショートの字幕にも、足りる範囲で再利用します。</p>
    <button type="button" onClick={onMake} disabled={busy}>{busy ? status || "作成中…" : "文字起こしを作る"}</button>
  </section> : null;
  const full = transcriptToText(transcript), speakers = [...new Set(transcript.map(segment => segment.speaker).filter(Boolean))];
  const stopsAt = transcriptStopsAt(transcript, durationSec);
  return <section className="card">
    <div className="result-head"><h2>全文の文字起こし</h2><CopyButton text={full} label="全文コピー" /></div>
    <p className="muted">{transcript.length}件の発言{speakers.length > 0 && ` ・ 話者 ${speakers.join(" / ")}`} ・ {full.length.toLocaleString()}文字</p>
    {stopsAt !== null && <p role="status">録音は {formatTimecode(durationSec!)} までありますが、文字起こしは {formatTimecode(stopsAt)} で終わっています。</p>}
    {stopsAt !== null && onMake && <button type="button" onClick={onMake} disabled={busy}>{busy ? status || "作成中…" : "続きを文字起こしする"}</button>}
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "閉じる" : "本文を表示"}</button>
    {open && <div className="transcript">{transcript.map((segment, i) => <div className="transcript-seg" key={i}>
      <div className="muted">{[segment.time, segment.speaker].filter(Boolean).join(" ")}</div><div>{segment.text}</div>
    </div>)}</div>}
  </section>;
}
