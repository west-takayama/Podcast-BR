// 廃止した画面(SNS投稿・Spotify本編・YouTube本編・経営分析)の記録を読み出す。
//
// 画面は無くなったが、端末の中の記録は**消していない**。投稿の実績や指標は作り直せないため、
// PUBLISHER へ引き継げるように、そのままの形で書き出す。ここから書き込むことはない。

const sources = [
  { key: "publisher", label: "SNS投稿", db: "podcast-br-publisher", store: "studio", id: "state" },
  { key: "spotify", label: "Spotify本編", db: "podcast-br-spotify", store: "packages", id: "episodes" },
  { key: "analytics", label: "経営分析", db: "podcast-br-analytics", store: "imports", id: "rows" },
  { key: "videoFeatures", label: "YouTube本編", db: "podcast-br-video-features", store: "features", id: "episodes" },
] as const;

/** 無いデータベースを作らずに読む。 */
function read(db: string, store: string, id: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(db);
    let missing = false;
    request.onupgradeneeded = () => { missing = true; request.transaction!.abort(); };
    request.onerror = () => missing ? resolve(undefined) : reject(request.error);
    request.onsuccess = () => {
      const opened = request.result;
      if (!opened.objectStoreNames.contains(store)) { opened.close(); resolve(undefined); return; }
      const get = opened.transaction(store).objectStore(store).get(id);
      get.onsuccess = () => { opened.close(); resolve(get.result); };
      get.onerror = () => { opened.close(); reject(get.error); };
    };
  });
}
const sizeOf = (value: unknown) => Array.isArray(value) ? value.length
  : value && typeof value === "object" ? "deliveries" in value ? (value as { deliveries: unknown[]; drafts?: object }).deliveries.length + Object.keys((value as { drafts?: object }).drafts ?? {}).length : Object.keys(value).length : 0;

export async function readLegacy() {
  const entries = await Promise.all(sources.map(async source => {
    const value = await read(source.db, source.store, source.id);
    // 回番号だけの行は、いまも使っている。旧版の選抜・承認・公開の記録があるときだけ数える
    const count = source.key !== "videoFeatures" ? sizeOf(value) : value && typeof value === "object"
      ? Object.values(value).filter(row => row.selected || row.approval || row.handoff || row.youtubeId).length : 0;
    return { ...source, value, count };
  }));
  return entries.filter(entry => entry.count > 0);
}
export type LegacyEntry = Awaited<ReturnType<typeof readLegacy>>[number];

export const legacyFile = (entries: LegacyEntry[], at = new Date()) => JSON.stringify({
  schema: "bridge-radio.studio.legacy.v1", exportedAt: at.toISOString(),
  note: "AI STUDIO で廃止した画面の記録。画像(Blob)は含まない。",
  ...Object.fromEntries(entries.map(entry => [entry.key, entry.value])),
}, (_key, value) => value instanceof Blob ? null : value, 1);
