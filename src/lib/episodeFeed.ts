import { transcriptGuid } from "./savedTranscript";

const feedUrl = "https://anchor.fm/s/10b7b57e4/podcast/rss";
const itunesNamespace = "http://www.itunes.com/dtds/podcast-1.0.dtd";
export type FeedEpisode = { guid: string; title: string; date: string; durationSec: number };

function durationSeconds(raw: string) {
  if (!/^\d{1,6}(?::[0-5]\d){0,2}$/.test(raw)) return 0;
  return raw.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

export function parseEpisodeFeed(xml: string): FeedEpisode[] {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  if (!document.querySelector("rss > channel") || document.querySelector("parsererror")) {
    throw new Error("配信一覧を読み取れませんでした。");
  }
  const episodes = new Map<string, FeedEpisode>();
  const conflicts = new Set<string>();
  const dateFormat = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" });
  for (const item of document.querySelectorAll("rss > channel > item")) {
    const guid = transcriptGuid(item.querySelector("guid")?.textContent ?? "");
    const title = item.querySelector("title")?.textContent?.trim();
    const date = Date.parse(item.querySelector("pubDate")?.textContent ?? "");
    const durationSec = durationSeconds(item.getElementsByTagNameNS(itunesNamespace, "duration")[0]?.textContent?.trim() ?? "");
    if (!guid || !title || !Number.isFinite(date) || !durationSec) continue;
    const row = { guid, title, date: dateFormat.format(date), durationSec };
    const prior = episodes.get(guid);
    if (prior && (prior.title !== row.title || prior.date !== row.date || prior.durationSec !== row.durationSec)) {
      conflicts.add(guid);
    }
    episodes.set(guid, row);
  }
  const verified = [...episodes.values()].filter(row => !conflicts.has(row.guid));
  if (!verified.length) throw new Error("GUIDと音源時間を確認できる配信回がありません。");
  return verified.sort((a, b) => b.date.localeCompare(a.date));
}

let cached: FeedEpisode[] | undefined;
let pending: Promise<FeedEpisode[]> | undefined;
export function getEpisodeFeed(refresh = false) {
  if (!refresh && cached) return Promise.resolve(cached);
  pending ??= (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(feedUrl, { credentials: "omit", signal: controller.signal });
      if (!response.ok) throw new Error("配信一覧を取得できませんでした。");
      cached = parseEpisodeFeed(await response.text());
      return cached;
    } catch {
      throw new Error("配信一覧を取得できませんでした。通信を確認し、再読込または詳細設定を使ってください。");
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  })();
  return pending;
}
