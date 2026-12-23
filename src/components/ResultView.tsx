import { lazy, Suspense, useState } from "react";
import CopyButton from "./CopyButton";
import ClipStudio from "./ClipStudio";
import EpisodeText from "./EpisodeText";
import TranscriptSection from "./TranscriptSection";
import type { EpisodeMeta } from "../lib/gemini";
import type { EpisodeRecord } from "../lib/history";
import type { Settings } from "../lib/settings";

const MusicStudio = lazy(() => import("../modules/music/MusicStudio"));

/** 履歴の1回分。文章の手直し、音声の取り出し、文字起こし、ショート、楽曲案。 */
export default function ResultView({ episode, meta, audioUrl, active, settings, onModelChanged, onChooseTitle, onEdit, onCastChange }: {
  episode: EpisodeRecord;
  /** 検索から開いたときは、見つけた場面が切り抜き候補の先頭に入っている。 */
  meta: EpisodeMeta;
  audioUrl?: string;
  active: boolean;
  settings: Settings;
  onModelChanged: (model: string) => void;
  onChooseTitle: (title: string) => void;
  onEdit: (patch: Partial<EpisodeMeta>) => void;
  onCastChange: (cast: string) => void;
}) {
  const [music, setMusic] = useState(false);
  const fileName = episode.originalAudio ? episode.fileName : episode.fileName.replace(/\.[a-z0-9]+$/i, ".mp3");
  const social = Object.entries({ X: meta.social?.x, Instagram: meta.social?.instagram, "メール・ブログ": meta.social?.newsletter }).filter((entry): entry is [string, string] => !!entry[1]);
  return <>
    <EpisodeText meta={meta} chosenTitle={episode.chosenTitle} onChooseTitle={onChooseTitle} onEdit={onEdit} cast={episode.cast} onCastChange={onCastChange} />
    {audioUrl && <section className="card">
      <h2>音声</h2>
      <audio controls preload="none" src={audioUrl} style={{ width: "100%" }} />
      <a className="dl" href={audioUrl} download={fileName}>⬇️ {episode.originalAudio ? "元の素材" : "変換済みMP3"}を保存</a>
    </section>}
    <TranscriptSection transcript={episode.transcript} />
    {(episode.audio || !!meta.clips?.length) && <ClipStudio clips={meta.clips ?? []} source={episode.audio} episodeId={episode.id} sourceRevision={episode.sourceRevision}
      transcriptRevision={episode.transcriptRevision} transcript={episode.transcript} uploaded={episode.uploaded} durationSec={episode.durationSec} originalAudio={!!episode.originalAudio}
      fileName={fileName} settings={settings} onModelChanged={onModelChanged} onClipsFound={clips => onEdit({ clips })} />}
    <details className="card fold" onToggle={event => { if (event.currentTarget.open) setMusic(true); }}>
      <summary>MUSIC STUDIO（この回から楽曲案を作る）</summary>
      {music && active && <Suspense fallback={<p className="muted">読み込み中…</p>}><MusicStudio key={episode.id} episodeId={episode.id} apiKey={settings.apiKey} model={settings.model} /></Suspense>}
    </details>
    {social.length > 0 && <details className="card fold"><summary>以前に作ったSNS告知文</summary>
      {social.map(([name, text]) => <div key={name} className="result-block"><div className="result-head"><h2>{name}</h2><CopyButton text={text} /></div><div className="result-body">{text}</div></div>)}
    </details>}
  </>;
}
