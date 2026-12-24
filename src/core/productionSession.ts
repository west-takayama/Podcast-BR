import { getEpisode, readProductionEntry, writeProductionEntry, writeProductionSource } from "../lib/history";
import type { UploadedAudio } from "../lib/gemini";
import type { EpisodeAnalysis } from "../modules/editorial/analysis";
import type { ShortsCheckpoint } from "../modules/shorts/checkpoint";
import { createProductionAsset, type ProductionAsset } from "./productionAsset";

export type ProductionSession = {
  id: string;
  original?: ProductionAsset;
  edited?: ProductionAsset;
};

export type ProductionCheckpoint = {
  revision: string;
  analysis?: EpisodeAnalysis;
  shorts?: ShortsCheckpoint;
};

export const originalKey = (id: string) => `production:${id}:original`;
export const editedKey = (id: string) => `production:${id}:edited`;
export const activeKey = "production:current";
export const checkpointKey = (id: string) => `production:${id}:checkpoint`;

type AssetReference = Omit<ProductionAsset, "file"> & Pick<File, "name" | "type" | "lastModified">;
export type SessionReference = { id: string; original?: AssetReference; edited?: AssetReference };

function reference({ file, ...asset }: ProductionAsset): AssetReference {
  return { ...asset, name: file.name, type: file.type, lastModified: file.lastModified };
}

export function selectOriginal(current: ProductionSession | undefined, file: File): ProductionSession {
  if (current?.original?.file === file) return current;
  return { id: current && !current.original ? current.id : crypto.randomUUID(), original: createProductionAsset(file),
    edited: current?.original ? undefined : current?.edited };
}

export async function saveProductionSource(session: ProductionSession, role: "original" | "edited") {
  const asset = session[role];
  if (!asset) return;
  const key = role === "original" ? originalKey(session.id) : editedKey(session.id);
  await writeProductionSource(key, asset.file, activeKey, {
    id: session.id,
    original: session.original && reference(session.original),
    edited: session.edited && reference(session.edited),
  } satisfies SessionReference);
}

export async function restoreProductionSession(): Promise<ProductionSession | undefined> {
  const stored = await readProductionEntry<SessionReference>(activeKey);
  if (!stored) return;
  const id = stored.id;
  async function load(ref: AssetReference | undefined, key: string, history = false) {
    if (!ref) return;
    let data = await readProductionEntry<Blob>(key);
    if (!data && history) {
      const episode = await getEpisode(id);
      if (episode && (!episode.sourceRevision || episode.sourceRevision === ref.id)) data = episode.audio;
    }
    if (!data) return;
    const { name, type, lastModified, ...asset } = ref;
    return { ...asset, file: data instanceof File ? data : new File([data], name, { type, lastModified }) };
  }
  const [original, edited] = await Promise.all([
    load(stored.original, originalKey(stored.id), true),
    load(stored.edited, editedKey(stored.id)),
  ]);
  // If history no longer holds the original, its saved offsets cannot be used with a replacement.
  return { id: stored.original && !original ? crypto.randomUUID() : stored.id, original, edited };
}

export const saveProductionCheckpoint = (id: string, checkpoint: ProductionCheckpoint) =>
  writeProductionEntry(checkpointKey(id), checkpoint);

export async function readProductionCheckpoint(id: string, revision?: string) {
  const checkpoint = await readProductionEntry<ProductionCheckpoint>(checkpointKey(id));
  return revision === undefined || checkpoint?.revision === revision ? checkpoint : undefined;
}

/** AI に聴かせるために軽くした音声と、端末で測ったこと。 */
export type PreparedAudio = { mp3: ArrayBuffer; durationSec: number; pauses: number[]; levels?: Float32Array };

// 分析が終わる前に画面が閉じても、変換と送信をやり直さずに済むための控え。
// 60分で15MBほどになるので、いま作っている1件だけを残す。
const preparedKey = "production:prepared", sentKey = "production:sent";
type Stage<T> = { id: string; revision: string; value: T };
const readStage = async <T>(key: string, id: string, revision: string) => {
  const stage = await readProductionEntry<Stage<T>>(key);
  return stage?.id === id && stage.revision === revision ? stage.value : undefined;
};
export const savePreparedAudio = (id: string, revision: string, value: PreparedAudio) =>
  writeProductionEntry(preparedKey, { id, revision, value } satisfies Stage<PreparedAudio>);
export const saveSentAudio = (id: string, revision: string, value: UploadedAudio) =>
  writeProductionEntry(sentKey, { id, revision, value } satisfies Stage<UploadedAudio>);
export async function readEarlyStages(id: string, revision: string) {
  const [prepared, sent] = await Promise.all([
    readStage<PreparedAudio>(preparedKey, id, revision), readStage<UploadedAudio>(sentKey, id, revision)]);
  return { prepared, sent };
}
