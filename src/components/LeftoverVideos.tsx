import { useCallback, useEffect, useState } from "react";
import { listLeftoverVideos, removeLeftoverVideos, type LeftoverVideos as Item } from "../core/leftoverVideos";
import type { ShortVideo } from "../modules/shorts/checkpoint";

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const total = (items: Item[]) => `${items.reduce((sum, item) => sum + item.videos.length, 0)}本・${megabytes(items.reduce((sum, item) => sum + item.bytes, 0))}`;

function save(video: ShortVideo) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(video.blob);
  link.download = video.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

/** 前の制作の動画が残っている端末にだけ出す。 */
export default function LeftoverVideos() {
  const [items, setItems] = useState<Item[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const load = useCallback(() => listLeftoverVideos().then(setItems, () => {}), []);
  useEffect(() => { void load(); }, [load]);
  const targets = items.filter(item => chosen.includes(item.id));

  const remove = async () => {
    setBusy(true);
    try {
      const removed = await removeLeftoverVideos(targets), kept = targets.length - removed.length;
      setMessage((removed.length ? `動画 ${total(removed)}を消しました。` : "") +
        (kept ? `${kept}件は、制作中になったか中身が変わったため、消していません。` : ""));
    } catch {
      setMessage("消せませんでした。動画はそのまま残っています。");
    }
    await load();
    setChosen([]);
    setConfirming(false);
    setBusy(false);
  };

  if (!items.length && !message) return null;
  return <details className="fold section-fold">
    <summary>端末に残っている動画の整理{items.length > 0 && `（${total(items)}）`}</summary>
    {items.length > 0 && <>
      <p className="muted">前の制作で書き出したショート動画です。いま制作中の分は出ません。
        消えるのは動画だけで、元の録音・タイトル・概要欄・字幕・履歴は残ります。</p>
      <ul className="leftovers">{items.map(item => <li key={item.id}>
        <label className="check">
          <input type="checkbox" checked={chosen.includes(item.id)} disabled={busy || confirming}
            onChange={event => setChosen(previous => event.target.checked ? [...previous, item.id] : previous.filter(id => id !== item.id))} />
          <span>{item.title}（{total([item])}）</span>
        </label>
        {item.videos.map((video, index) => <button key={index} type="button" onClick={() => save(video)}>
          ⬇️ {video.title}（{megabytes(video.blob.size)}）を保存
        </button>)}
      </li>)}</ul>
      {confirming ? <div className="confirm" role="alertdialog" aria-label="動画を消す前の確認">
        <p>選んだ動画 {total(targets)}を、この端末から消します。<strong>保存していない動画は元に戻せません。</strong>
          ほかのタブで制作中なら、先に閉じてください。</p>
        <div className="row-buttons">
          <button type="button" disabled={busy} onClick={() => setConfirming(false)}>やめる</button>
          <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>消す</button>
        </div>
      </div> : <button type="button" disabled={!targets.length} onClick={() => { setMessage(""); setConfirming(true); }}>選んだ動画を端末から消す</button>}
    </>}
    {message && <p role="status">{message}</p>}
  </details>;
}
