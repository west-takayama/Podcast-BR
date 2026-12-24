// 前の制作で書き出したショート動画の片づけ（CEO 決裁 A00-STUDIO-02）。
//
// 途中から再開できるように、制作の記録は動画ごと端末に残る。次の制作を始めると画面からは
// たどれなくなるのに、容量だけは使い続けていた。
//
// 消すのは**利用者が選んだ動画だけ**。分析・文章・字幕・元の録音・履歴には触れない。
// いま制作中の分は、一覧にも出さず、消す直前にももう一度確かめる。
import { getEpisode, productionKeys, readProductionEntry, updateProductionEntries } from "../lib/history";
import type { ShortVideo } from "../modules/shorts/checkpoint";
import { activeKey, checkpointKey, readProductionCheckpoint, type ProductionCheckpoint, type SessionReference } from "./productionSession";

export type LeftoverVideos = { id: string; title: string; videos: ShortVideo[]; bytes: number; mark: string };

const videosOf = (checkpoint?: ProductionCheckpoint) => Object.values(checkpoint?.shorts?.videos ?? {});
/** 見せたときと同じ中身か。 */
const markOf = (checkpoint: ProductionCheckpoint) => JSON.stringify([checkpoint.revision,
  videosOf(checkpoint).map(video => [video.filename, video.startMs, video.endMs, video.blob.size])]);

export async function listLeftoverVideos(): Promise<LeftoverVideos[]> {
  const [keys, current] = await Promise.all([productionKeys(), readProductionEntry<SessionReference>(activeKey)]);
  const found: LeftoverVideos[] = [];
  for (const key of keys) {
    const id = /^production:(.+):checkpoint$/.exec(String(key))?.[1];
    if (!id || id === current?.id) continue;
    const checkpoint = await readProductionCheckpoint(id), videos = videosOf(checkpoint);
    if (!checkpoint || !videos.length) continue;
    const episode = await getEpisode(id);
    found.push({ id, title: episode?.chosenTitle || episode?.fileName || videos[0].parent?.title || "履歴に無い制作", videos,
      bytes: videos.reduce((sum, video) => sum + video.blob.size, 0), mark: markOf(checkpoint) });
  }
  return found;
}

/** 選ばれた制作の動画だけを消し、実際に消したものを返す。 */
export async function removeLeftoverVideos(chosen: LeftoverVideos[]): Promise<LeftoverVideos[]> {
  const targets = new Map(chosen.map(item => [checkpointKey(item.id), item]));
  const removed: LeftoverVideos[] = [];
  await updateProductionEntries([...targets.keys()], activeKey, (value, current, key) => {
    const target = targets.get(key)!, checkpoint = value as ProductionCheckpoint;
    if ((current as SessionReference | undefined)?.id === target.id || markOf(checkpoint) !== target.mark) return undefined;
    removed.push(target);
    return { ...checkpoint, shorts: { ...checkpoint.shorts!, videos: {} } } satisfies ProductionCheckpoint;
  });
  return removed;
}
