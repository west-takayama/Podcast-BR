import { useEffect, useRef, useState } from "react";
import { getEpisodeFeed, type FeedEpisode } from "../lib/episodeFeed";

export default function FeedEpisodePicker({ selected, onSelect }: {
  selected?: FeedEpisode; onSelect: (row: FeedEpisode) => void;
}) {
  const [rows, setRows] = useState<FeedEpisode[]>([]);
  const [query, setQuery] = useState("");
  const [date, setDate] = useState("");
  const [limit, setLimit] = useState(20);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const read = async (refresh = false) => {
    const version = ++request.current;
    setLoading(true);
    setError("");
    try {
      const result = await getEpisodeFeed(refresh);
      if (request.current === version) setRows(result);
    } catch (issue) {
      if (request.current === version) setError(issue instanceof Error ? issue.message : "配信一覧を取得できませんでした。");
    } finally {
      if (request.current === version) setLoading(false);
    }
  };
  useEffect(() => () => { request.current++; }, []);
  const keyword = query.trim().normalize("NFKC").toLowerCase();
  const found = rows.filter(row => (!date || date === row.date) && row.title.normalize("NFKC").toLowerCase().includes(keyword));
  return <details className="fold" onToggle={event => {
    if (event.currentTarget.open && !loading && !rows.length && !error) void read();
  }}>
    <summary>{selected ? `選択中 · ${selected.title}` : "配信回を選ぶ"}</summary>
    <label>タイトル検索<input type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(20); }} /></label>
    <label>配信日（日本時間）<input type="date" value={date} onChange={e => { setDate(e.target.value); setLimit(20); }} /></label>
    <button type="button" disabled={loading} onClick={() => void read(true)}>配信一覧を再読込</button>
    {loading && <p role="status">配信一覧を読み込んでいます…</p>}
    {error && <p role="status">{error}</p>}
    {!loading && rows.length > 0 && !found.length && <p>条件に一致する配信回がありません。</p>}
    {found.slice(0, limit).map(row => <div key={row.guid}>
      <button type="button" aria-pressed={row.guid === selected?.guid} onClick={() => onSelect(row)}>
        {row.date} · {row.title} · {Math.floor(row.durationSec / 60)}:{String(row.durationSec % 60).padStart(2, "0")}
      </button>
    </div>)}
    {found.length > limit && <button type="button" onClick={() => setLimit(limit + 20)}>さらに表示</button>}
  </details>;
}
