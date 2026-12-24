import { useEffect, useState } from "react";
import { legacyFile, readLegacy, type LegacyEntry } from "../lib/legacyData";

/** 廃止した画面の記録が残っている端末にだけ出す。 */
export default function LegacyData() {
  const [entries, setEntries] = useState<LegacyEntry[]>([]);
  const [message, setMessage] = useState("");
  useEffect(() => { let active = true; void readLegacy().then(found => { if (active) setEntries(found); }, () => {}); return () => { active = false; }; }, []);
  if (!entries.length) return null;
  return <details className="fold section-fold">
    <summary>以前の投稿・配信・分析の記録</summary>
    <p className="muted">投稿管理は BRIDGE RADIO PUBLISHER に移りました。この端末の記録は消していません。引き継ぎ用に書き出せます。</p>
    <ul>{entries.map(entry => <li key={entry.key}>{entry.label} {entry.count}件</li>)}</ul>
    <button type="button" onClick={() => {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([legacyFile(entries)], { type: "application/json" }));
      link.download = `studio-legacy-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
      setMessage("書き出しました。投稿文や公開URLを含むため、取り扱いに注意してください。");
    }}>記録を書き出す</button>
    {message && <p role="status">{message}</p>}
  </details>;
}
