import { useEffect, useState } from "react";
import { composeCopy, inspect, postText } from "../../../engine/core/checks";
import type { Job } from "../../../engine/core/types";
import { fitImage, sendPostSet, type Access } from "./engineClient";
import { networkLabels, postIdPattern, seriesLabels, type Network, type PostInstruction, type Series } from "./engineContract";

type Media = { blob: Blob; url: string; width: number; height: number; durationMs?: number; changed: boolean };

/** 制作室向け。素材を選ぶと、指示書(JSON)とSHA-256を作ってDriveの「受付」へ置く。 */
export default function EnginePostForm({ disabled, networks, submit }: { disabled: boolean; networks: Network[]; submit: (send: (access: Access) => Promise<string>) => Promise<void> }) {
  const [series, setSeries] = useState<Series>("manga");
  const [postId, setPostId] = useState("");
  const [number, setNumber] = useState("");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [tags, setTags] = useState("");
  const [at, setAt] = useState("");
  const [targets, setTargets] = useState<Network[]>(["instagram"]);
  const [media, setMedia] = useState<Media>();
  const [rights, setRights] = useState(false);
  const [ai, setAi] = useState("");
  const [kids, setKids] = useState("");
  const [error, setError] = useState("");
  const [progress, setProgress] = useState(0);
  useEffect(() => () => { if (media) URL.revokeObjectURL(media.url); }, [media]);

  const choose = async (file: File | undefined) => {
    setError(""); setMedia(undefined);
    if (!file) return;
    try {
      if (file.type === "video/mp4") {
        const url = URL.createObjectURL(file), video = document.createElement("video");
        video.preload = "metadata"; video.src = url;
        await new Promise((resolve, reject) => { video.onloadedmetadata = resolve; video.onerror = () => reject(new Error("動画を読めません。")); });
        setMedia({ blob: file, url, width: video.videoWidth, height: video.videoHeight, durationMs: Math.round(video.duration * 1000), changed: false });
      } else {
        const fitted = await fitImage(file);
        setMedia({ ...fitted, url: URL.createObjectURL(fitted.blob) });
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : "素材を読めません。"); }
  };
  const hashtags = tags.split(/[\s　]+/).filter(Boolean).map(tag => tag.replace(/^[＃#]?/, "#"));
  const review = { rights: rights ? "confirmed" as const : null, ai: (ai || null) as "none" | "caption" | "platform" | null, madeForKids: kids ? kids === "yes" : null };
  // エンジンと同じ検査をここで先に見せる。送ってから10分待って断られる、を無くす。
  const problems = targets.map(network => {
    const copy = composeCopy(network, { title, text, hashtags, visibility: "public" });
    const job = { network, copy, review, media: media ? { fileId: "", name: "", sha256: "0".repeat(64), mime: media.blob.type, bytes: media.blob.size, width: media.width, height: media.height, durationMs: media.durationMs } : null } as Job;
    return { network, copy, reasons: inspect(job, undefined) };
  });
  const invalid = !postIdPattern.test(postId) || !title.trim() || !targets.length || (series !== "text" && !media) || problems.some(row => row.reasons.length);

  return <section className="card">
    <details>
      <summary><strong>投稿セットを作る</strong></summary>
      <p className="muted">素材と投稿文から指示書を作り、Driveの「受付」に置きます。投稿はまだされません。</p>
      <fieldset disabled={disabled}>
        <label>種類<select value={series} onChange={event => setSeries(event.target.value as Series)}>{Object.entries(seriesLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label>制作ID(作品ごとに1つ。半角英数字)<input value={postId} maxLength={80} placeholder="例: B03-COMIC-03-017-IG" onChange={event => setPostId(event.target.value.trim())} /></label>
        <label>番号(任意)<input type="number" min="0" value={number} onChange={event => setNumber(event.target.value)} /></label>
        {series !== "text" && <label>素材(MP4・JPEG・PNG)<input type="file" accept="video/mp4,image/jpeg,image/png" onChange={event => void choose(event.target.files?.[0])} /></label>}
        {media && (media.durationMs ? <video controls playsInline src={media.url} /> : <img src={media.url} alt="投稿する画像" style={{ maxWidth: "100%" }} />)}
        {media && <p className="muted">{media.width}×{media.height}{media.changed && " · Instagramの規格(4:5以上・JPEG)に合わせ、余白を足しました。切り抜きはしていません。"}</p>}
        <label>題名<input value={title} maxLength={200} onChange={event => setTitle(event.target.value)} /></label>
        <label>投稿文<textarea aria-label="投稿セットの投稿文" value={text} onChange={event => setText(event.target.value)} /></label>
        <label>ハッシュタグ(空白区切り)<input value={tags} onChange={event => setTags(event.target.value)} /></label>
        <label>予約日時(日本時間。空なら自動で空きに入れる)<input type="datetime-local" value={at} onChange={event => setAt(event.target.value)} /></label>
        <div role="group" aria-label="投稿先">{networks.map(network => <label className="check" key={network}><input type="checkbox" checked={targets.includes(network)}
          onChange={event => setTargets(event.target.checked ? [...targets, network] : targets.filter(value => value !== network))} />{networkLabels[network]}</label>)}</div>
        <label className="check"><input type="checkbox" checked={rights} onChange={event => setRights(event.target.checked)} />第三者の権利を確認した</label>
        <label>生成AIの表示<select aria-label="投稿セットの生成AI表示" value={ai} onChange={event => setAi(event.target.value)}><option value="">選択してください</option><option value="none">不要</option><option value="caption">本文に明記した</option><option value="platform">媒体のAI表示が必要</option></select></label>
        {targets.includes("youtube") && <label>子ども向け<select value={kids} onChange={event => setKids(event.target.value)}><option value="">選択してください</option><option value="no">いいえ</option><option value="yes">はい</option></select></label>}
        {(title || media) && problems.map(row => <div key={row.network} className="publisher-network"><strong>{networkLabels[row.network]}</strong>
          {row.reasons.length ? <ul>{row.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul> : <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{postText(row.copy)}</pre>}</div>)}
        {error && <p role="alert">{error}</p>}
        <button type="button" disabled={invalid} onClick={() => void submit(async access => {
          if (access.status.jobs.some(job => job.postId === postId && !["held", "approval", "ready", "cancelled", "failed"].includes(job.state))) throw new Error("この制作IDは送信済みです。別のIDにしてください。");
          const post: Omit<PostInstruction, "schema" | "media"> = { postId, series, ...(number ? { number: Number(number) } : {}), title: title.trim(), text, hashtags,
            targets: Object.fromEntries(targets.map(network => [network, at ? { at } : {}])), review };
          await sendPostSet(access, post, media ?? null, setProgress);
          setProgress(0); setMedia(undefined); setPostId(""); setTitle(""); setText(""); setRights(false); setAi("");
          return "受付に置きました。次の実行で検査し、一覧に出ます。";
        })}>受付に置く{progress > 0 && ` ${Math.round(progress * 100)}%`}</button>
      </fieldset>
    </details>
  </section>;
}
