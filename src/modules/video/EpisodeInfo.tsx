import { useEffect, useState } from "react";
import { newFeature, type Feature } from "./feature";
import { getFeature, updateFeature } from "./store";

export function useFeature(id?: string) {
  const [row, setRow] = useState<Feature>();
  useEffect(() => {
    if (!id) return;
    let version = 0, active = true;
    const load = () => {
      const current = ++version;
      void getFeature(id).then(value => {
        if (active && current === version) setRow(value ?? newFeature(id));
      }).catch(() => { if (active && current === version) setRow(newFeature(id)); });
    };
    const change = (event: Event) => { if ((event as CustomEvent<string>).detail === id) load(); };
    load();
    window.addEventListener("studio-video-feature", change);
    return () => { active = false; window.removeEventListener("studio-video-feature", change); };
  }, [id]);
  return id && row?.episodeId === id ? row : undefined;
}

/**
 * ショートに添える本編の情報。**任意**。入れると、動画に回番号、投稿文に「本編 第N回」が入り、
 * 投稿管理(PUBLISHER)へ渡すJSONにも残る。以前はここを埋めて「選抜」しないと1本も作れなかった。
 */
export default function EpisodeInfo({ feature, suggestedTitle }: { feature: Feature; suggestedTitle: string }) {
  const [message, setMessage] = useState("");
  const saved = !!(feature.number && feature.title);
  return <details className="card fold" open={!saved}>
    <summary>{saved ? `本編 第${feature.number}回「${feature.title}」` : "本編の回番号を入れる（任意）"}</summary>
    <p className="muted">動画に回番号、投稿文に「本編 第○回」が入ります。入れなくてもショートは作れます。</p>
    <form key={`${feature.episodeId}:${feature.number}:${feature.title}:${suggestedTitle}`} onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget), number = String(fields.get("number")).trim(), title = String(fields.get("title")).trim();
      if (number && (!/^[0-9]{1,6}$/.test(number) || !title)) { setMessage("回番号は数字で、タイトルと一緒に入れてください。"); return; }
      void updateFeature(feature.episodeId, row => ({ ...row, number, title: number ? title : "" }))
        .then(() => setMessage(number ? "保存しました。これから書き出す動画に入ります。" : "回番号なしにしました。"), () => setMessage("端末に保存できませんでした。"));
    }}>
      <label>回番号<input name="number" defaultValue={feature.number} type="text" inputMode="numeric" maxLength={6} /></label>
      <label>本編タイトル<input name="title" type="text" defaultValue={feature.title || suggestedTitle} maxLength={100} /></label>
      <button>保存</button>
    </form>
    {message && <p role="status">{message}</p>}
  </details>;
}
