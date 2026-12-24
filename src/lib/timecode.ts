/** "MM:SS" または "HH:MM:SS" をミリ秒に変換する。読めない場合は null。 */
export function parseTimestamp(text: string): number | null {
  // AI は "01:23" のほかに "83"(秒)や "1:23.4" のように返してくることがある。
  // 読めないものを捨てると候補が全滅するため、素直に受け取れる形は受け取る。
  const cleaned = text.trim().replace(/[秒s]$/i, "").replace(/分/g, ":");
  if (!cleaned) return null;
  const parts = cleaned.split(":").map((p) => Number(p));
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  if (parts.length === 1) return parts[0] * 1000;
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  return null;
}

/** 秒を "MM:SS" に整える。60分を超えても分表記のまま(例 "72:30")。 */
export function formatTimecode(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
