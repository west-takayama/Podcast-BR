import type { VideoSpec } from "../../lib/shortDelivery";
import type { VideoProfile } from "../../lib/video/profiles";
import type { Instruction } from "./contract";
import type { FailureDetail } from "./failure";
import type { DisplayCue } from "../../lib/video/captionAlignment";
import type { Clip, UploadedAudio } from "../../lib/gemini";

export type SavedOutput = { driveFileId: string; sha256: string; bytes: number; mime: string };
type Output = { id: string; body?: Blob; captions?: DisplayCue[]; opfs?: string; saved?: SavedOutput; elapsedMs?: number; manifestId?: string; manifest?: SavedOutput; publisher?: { candidateId: string; versionId: string; startMs: number; endMs: number };
  /** A05-SHORT-R2: facts read at render time, and the post TXT saved before the manifest. */
  delivery?: { videoSpec: VideoSpec | null; captions: boolean }; textId?: string; text?: SavedOutput };
export type Journal = {
  usageId?: string;
  videoProfile?: VideoProfile | "legacy" | "standard";
  aiAudio?: UploadedAudio;
  copy?: { title?: string; description?: string; social?: string };
  legacyUsageIncomplete?: boolean;
  input: Instruction; folderId: string; startedAt?: number; pendingFailure?: { id?: string; detail: FailureDetail; body?: Blob }; startReport?: { id: string; body: Blob; saved?: SavedOutput }; clips?: Clip[]; outputs: Record<string, Output>;
  receipt?: { id: string; body: Blob; saved?: SavedOutput };
};

export function instructionJournalKey(input: Instruction) {
  return input.direction ? "direction:" + input.jobId : "episode:" + input.episodeId;
}

export async function connectStore<T>(key: string, value?: T): Promise<T | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("bridge-connect-v2", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("jobs");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction("jobs", value === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("jobs");
      const req = value === undefined ? store.get(key) : store.put(value, key);
      tx.oncomplete = () => resolve(value === undefined ? req.result : value);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export function singleExecutor<T>(key: string, work: () => Promise<T>) {
  if (!navigator.locks) throw new Error("重複防止に必要な端末機能がありません。");
  return navigator.locks.request("bridge-connect-v2:" + key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error("別タブで処理中です。");
    return work();
  });
}

export async function executorId() {
  if (!navigator.locks) throw new Error("重複防止に必要な端末機能がありません。");
  return navigator.locks.request("bridge-connect-v2:device", async () => {
    const id = await connectStore<string>("executor");
    if (id) return id;
    const created = crypto.randomUUID();
    await connectStore("executor", created);
    return created;
  });
}
