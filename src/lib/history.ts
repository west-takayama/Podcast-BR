// エピソード履歴の保存(IndexedDB)。
// localStorage ではなく IndexedDB を使うのは、MP3 の Blob をそのまま保持したいため。
// 保存はすべて端末内で完結し、外部には送信されない。

import type { EpisodeMeta, TranscriptSegment, UploadedAudio } from "./gemini";
import { musicId, type SavedMusic } from "../modules/music/music";

const DB_NAME = "podcast-br";
const DB_VERSION = 3;
const STORE = "episodes";
/** 変換は済んだが文章が未完成の1件を置く場所。中断からの復帰に使う。 */
const PENDING_STORE = "pending";
const PENDING_KEY = "current";
/** 制作の途中経過と素材を置く場所。 */
const ASSET_STORE = "assets";
/** 端末のストレージを圧迫しないよう、音声を保持する件数を絞る。 */
const MAX_AUDIO_RETAINED = 5;

export interface EpisodeRecord {
  id: string;
  createdAt: number;
  /**
   * 最後に手を入れた時刻。
   *
   * 控えを戻すときに「どちらが新しいか」を決めるのに要る。
   * createdAt は作った瞬間の値で**あとから変わらない**ので、同じ回どうしを
   * 比べても必ず引き分けになり、判定として働かなかった。
   * 古い控えを読ませると、直したタイトルが黙って元に戻っていた。
   */
  updatedAt?: number;
  fileName: string;
  durationSec: number;
  removedSec: number;
  meta: EpisodeMeta;
  chosenTitle: string;
  originalAudio?: boolean;
  sourceRevision?: string;
  transcriptRevision?: string;
  publishedGuid?: string;
  audio?: Blob; // 古い履歴では削除されている場合がある
  /** 全文書き起こし。作った回だけ入る。 */
  transcript?: TranscriptSegment[];
  music?: SavedMusic;
  musicVersions?: SavedMusic[];
  /** アップロード済み音声の参照。48時間以内なら文章だけ作り直せる。 */
  uploaded?: UploadedAudio;
  /** 端末側で検出した話の切り替わり候補(秒)。作り直しでも使う。 */
  pauses?: number[];
  /** 今回の出演者。説明文の頭に出すために回ごとに持つ。 */
  cast?: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("createdAt", "createdAt");
      }
      if (!db.objectStoreNames.contains(PENDING_STORE)) {
        db.createObjectStore(PENDING_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(ASSET_STORE)) {
        db.createObjectStore(ASSET_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("履歴データベースを開けませんでした"));
  });
}

function tx<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
  storeName: string = STORE,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode);
        const req = fn(transaction.objectStore(storeName));
        transaction.onabort = () => { db.close(); reject(transaction.error ?? new Error("履歴の操作を中断しました")); };
        req.onerror = () => reject(req.error ?? new Error("履歴の操作に失敗しました"));
        transaction.oncomplete = () => { db.close(); resolve(req.result); };
      }),
  );
}

export async function listEpisodes(): Promise<EpisodeRecord[]> {
  const all = await tx<EpisodeRecord[]>("readonly", (s) => s.getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export const getEpisode = (id: string) => tx<EpisodeRecord | undefined>("readonly", (store) => store.get(id));

export async function readProductionEntry<T>(id: string): Promise<T | undefined> {
  const row = await tx<{ value: T } | undefined>("readonly", (store) => store.get(id), ASSET_STORE);
  return row?.value;
}

export const writeProductionEntry = (id: string, value: unknown) =>
  tx("readwrite", (store) => store.put({ id, value }), ASSET_STORE);

async function writeStores(names: string | string[], write: (transaction: IDBTransaction) => void) {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(names, "readwrite");
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onabort = () => { db.close(); reject(transaction.error ?? new Error("端末に保存できませんでした")); };
    write(transaction);
  });
}

export const episodeMusicVersions = (episode?: EpisodeRecord) =>
  episode?.musicVersions ?? (episode?.music ? [episode.music] : []);

export async function saveEpisodeMusic(id: string, music: SavedMusic, expected: {
  musicRevision?: string; sourceRevision?: string; transcriptRevision?: string;
}): Promise<SavedMusic[]> {
  let conflict = "";
  let versions: SavedMusic[] = [];
  try {
    await writeStores(STORE, transaction => {
      const store = transaction.objectStore(STORE);
      const request = store.get(id);
      request.onsuccess = () => {
        const episode = request.result as EpisodeRecord | undefined;
        versions = episodeMusicVersions(episode);
        const index = versions.findIndex(item => musicId(item) === musicId(music));
        if (!episode || versions[index]?.revision !== expected.musicRevision ||
            (expected.musicRevision === undefined && index >= 0) ||
            episode.sourceRevision !== expected.sourceRevision || episode.transcriptRevision !== expected.transcriptRevision) {
          conflict = "履歴または文字起こしが別の画面で変更されました。編集中の内容をコピーしてから開き直してください。";
          transaction.abort();
          return;
        }
        versions = index < 0 ? [...versions, music] : versions.map((item, i) => i === index ? music : item);
        store.put({ ...episode, musicVersions: versions, updatedAt: Date.now() });
      };
    });
  } catch (error) {
    if (conflict) throw new Error(conflict);
    throw error;
  }
  return versions;
}

export function writeProductionSource(id: string, file: File, activeKey: string, active: unknown) {
  return writeStores(ASSET_STORE, transaction => {
    const store = transaction.objectStore(ASSET_STORE);
    store.put({ id, value: file });
    store.put({ id: activeKey, value: active });
  });
}

export const productionKeys = () => tx<IDBValidKey[]>("readonly",
  (store) => store.getAllKeys(IDBKeyRange.bound("production:", "production:\uffff")), ASSET_STORE);

/**
 * guard と対象を**同じ処理の中で読み直してから**書き換える。別のタブが先に書いても、古い判断で上書きしない。
 * update が undefined を返した対象は、そのまま残す。
 */
export function updateProductionEntries(ids: string[], guard: string, update: (value: unknown, guard: unknown, id: string) => unknown) {
  return writeStores(ASSET_STORE, transaction => {
    const store = transaction.objectStore(ASSET_STORE);
    const head = store.get(guard);
    head.onsuccess = () => {
      for (const id of ids) {
        const row = store.get(id);
        row.onsuccess = () => {
          const next = row.result && update(row.result.value, head.result?.value, id);
          if (next !== undefined) store.put({ id, value: next });
        };
      }
    };
  });
}

export async function saveEpisode(record: EpisodeRecord, stagedAudioKey?: string): Promise<void> {
  const row = { updatedAt: Date.now(), ...record };
  if (stagedAudioKey) {
    await writeStores([STORE, ASSET_STORE], transaction => {
      transaction.objectStore(STORE).put(row);
      transaction.objectStore(ASSET_STORE).delete(stagedAudioKey);
    });
  } else {
    await tx("readwrite", (store) => store.put(row));
  }
  await pruneAudio();
}

// A revision event carries only the local episode ID. It invalidates open editors in other tabs.
const revisionListeners = new Set<(id: string) => void>();
let revisionChannel: BroadcastChannel | undefined;

function getRevisionChannel() {
  if (!revisionChannel && typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
    revisionChannel = new BroadcastChannel("podcast-br-episode-revision");
    revisionChannel.onmessage = ({ data }) => {
      if (typeof data === "string") revisionListeners.forEach(listener => listener(data));
    };
  }
  return revisionChannel;
}

export function subscribeEpisodeRevisions(listener: (id: string) => void) {
  getRevisionChannel();
  revisionListeners.add(listener);
  return () => { revisionListeners.delete(listener); };
}

export async function updateEpisode(
  id: string,
  patch: Partial<EpisodeRecord> | ((existing: EpisodeRecord) => Partial<EpisodeRecord>),
  preserveSource = false,
): Promise<void> {
  let revisionChanged = false;
  await writeStores(STORE, transaction => {
    const store = transaction.objectStore(STORE);
    const request = store.get(id);
    request.onsuccess = () => {
      const existing = request.result as EpisodeRecord | undefined;
      if (!existing) return;
      const changes = typeof patch === "function" ? patch(existing) : patch;
      if (!Object.keys(changes).length) return;
      const updatedAt = "updatedAt" in changes ? changes.updatedAt : Date.now();
      const next = { ...existing, ...changes, id, updatedAt };
      if ("transcript" in changes) next.transcriptRevision = crypto.randomUUID();
      if ("audio" in changes && !preserveSource) {
        next.sourceRevision = crypto.randomUUID();
        delete next.publishedGuid;
        if (!("transcript" in changes)) {
          delete next.transcript;
          delete next.transcriptRevision;
        }
      }
      revisionChanged = "transcript" in changes || ("audio" in changes && !preserveSource);
      store.put(next);
    };
  });
  if (revisionChanged) {
    revisionListeners.forEach(listener => listener(id));
    getRevisionChannel()?.postMessage(id);
  }
}

export async function findPublishedEpisode(guid: string): Promise<EpisodeRecord | undefined> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, "readonly");
      const query = transaction.objectStore(STORE).openCursor();
      let match: EpisodeRecord | undefined;
      query.onsuccess = () => {
        const cursor = query.result;
        if (!cursor) return;
        const row = cursor.value as EpisodeRecord;
        if (row.publishedGuid === guid || row.id === `published:${guid}`) match = row;
        else cursor.continue();
      };
      transaction.oncomplete = () => resolve(match);
      transaction.onabort = () => reject(transaction.error ?? new Error("制作履歴を開けません。"));
    });
  } finally { db.close(); }
}

export async function attachSavedTranscript(snapshot: EpisodeRecord, guid: string, transcript: TranscriptSegment[]) {
  let attached = false;
  await writeStores(STORE, transaction => {
    const store = transaction.objectStore(STORE);
    const query = store.openCursor();
    let current: EpisodeRecord | undefined;
    query.onsuccess = () => {
      const cursor = query.result;
      if (cursor) {
        const row = cursor.value as EpisodeRecord;
        if (row.id === snapshot.id) current = row;
        else if (row.publishedGuid === guid || row.id === `published:${guid}`) return;
        cursor.continue();
        return;
      }
      if (!current || current.transcript?.length || current.sourceRevision !== snapshot.sourceRevision ||
          current.transcriptRevision !== snapshot.transcriptRevision || current.durationSec !== snapshot.durationSec ||
          (current.publishedGuid !== undefined && current.publishedGuid !== guid)) return;
      store.put({ ...current, publishedGuid: guid, transcript,
        transcriptRevision: crypto.randomUUID(), updatedAt: Date.now() });
      attached = true;
    };
  });
  if (!attached) throw new Error("制作履歴が更新されたか、この配信回は登録済みです。履歴を確認してください。");
  revisionListeners.forEach(listener => listener(snapshot.id));
  getRevisionChannel()?.postMessage(snapshot.id);
}

export async function registerTranscriptEpisode(guid: string, title: string, durationSec: number, transcript: TranscriptSegment[]) {
  const id = `published:${guid}`;
  await writeStores(STORE, transaction => {
    const store = transaction.objectStore(STORE);
    const query = store.openCursor();
    query.onsuccess = () => {
      const cursor = query.result;
      if (cursor) {
        if ((cursor.value as EpisodeRecord).publishedGuid === guid) transaction.abort();
        else cursor.continue();
        return;
      }
      const record: EpisodeRecord = {
        id, createdAt: Date.now(), fileName: title, durationSec, removedSec: 0, chosenTitle: title,
        meta: { titles: [title], description: "", showNotes: "", chapters: [], hashtags: [], transcriptSummary: "", keywords: [] },
        publishedGuid: guid, transcript, transcriptRevision: crypto.randomUUID(),
      };
      store.add(record);
    };
  });
  return id;
}

export async function deleteEpisode(id: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(id));
}

/** 新しい順に MAX_AUDIO_RETAINED 件だけ音声を残し、それ以前は本文だけ残す。 */
async function pruneAudio(): Promise<void> {
  const all = await listEpisodes();
  const stale = all.slice(MAX_AUDIO_RETAINED).filter((r) => r.audio);
  for (const record of stale) {
    await updateEpisode(record.id, current => ({ audio: undefined, updatedAt: current.updatedAt }), true);
  }
}

/** 履歴をすべて消す。 */
export async function deleteAllEpisodes(): Promise<void> {
  await tx("readwrite", (s) => s.clear());
}

/** 本文は残したまま音声だけ消す。端末の空き容量を取り戻すため。 */
export async function dropAllAudio(): Promise<void> {
  const all = await listEpisodes();
  for (const record of all) {
    if (!record.audio) continue;
    await updateEpisode(record.id, current => ({ audio: undefined, updatedAt: current.updatedAt }), true);
  }
}

/**
 * 旧版の制作で、変換だけ終わって文章が未完成のまま残った1件。新しくは作らない。
 * 残っている端末では「作成」から素材として引き継げる。
 */
export interface PendingConversion {
  createdAt: number;
  fileName: string;
  durationSec: number;
  mp3: Blob;
  originalAudio?: boolean;
  cast?: string;
}

export async function loadPending(): Promise<PendingConversion | null> {
  return (await tx<PendingConversion | undefined>("readonly", (s) => s.get(PENDING_KEY), PENDING_STORE)) ?? null;
}

export async function clearPending(): Promise<void> {
  await tx("readwrite", (s) => s.delete(PENDING_KEY), PENDING_STORE);
}

export function totalAudioBytes(records: EpisodeRecord[]): number {
  return records.reduce((n, r) => n + (r.audio?.size ?? 0), 0);
}

export function formatDate(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}分${String(s).padStart(2, "0")}秒`;
}
