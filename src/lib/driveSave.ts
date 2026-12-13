import { withParentTitle, type ShortParent } from "../modules/video/feature";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { DELIVERY_DECISION, deliveryDetails, POSTING_FOLDER_NAME, postingDetails, postingFitness, probeShortVideo, shortPostText,
  type ShortManifest } from "./shortDelivery";

const CANDIDATE_FOLDER_PRODUCTION = "14tBUxITSF8mdAx5eAtBqZvGeKbSq-oqu";
/** 04_ショート動画: delivery here is the publication approval (A00-DEC-20261213-02). Matched by ID, never by name. */
const POSTING_FOLDER_PRODUCTION = "1DULFq2icNQ0WPKk9Vq0ju0inH0QhZeCq";
// A staging build names both folders, so its bundle holds no production folder ID and cannot write to
// 01 or 04. vite.config.ts refuses a staging build that names only one, a malformed ID or a production ID.
// Release builds set neither variable. Node scripts have no import.meta.env.
export const CANDIDATE_FOLDER_ID: string = import.meta.env?.VITE_CANDIDATE_FOLDER_ID || CANDIDATE_FOLDER_PRODUCTION;
export const CANDIDATE_FOLDER_URL = `https://drive.google.com/drive/folders/${CANDIDATE_FOLDER_ID}`;
export const POSTING_FOLDER_ID: string = import.meta.env?.VITE_POSTING_FOLDER_ID || POSTING_FOLDER_PRODUCTION;
export const POSTING_FOLDER_URL = `https://drive.google.com/drive/folders/${POSTING_FOLDER_ID}`;
/** "candidate": 01_投稿候補, no approval. "posting": 04_ショート動画, approved and picked up for posting. */
export type DriveTarget = "candidate" | "posting";
const folderOf = (target: DriveTarget) => target === "posting" ? POSTING_FOLDER_ID : CANDIDATE_FOLDER_ID;
const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FIELDS = "id,name,mimeType,parents,trashed,appProperties,createdTime";
const BLOB_DIGESTS = new WeakMap<Blob, string>();

export interface DriveShort {
  blob: Blob;
  parent?: ShortParent;
  title: string;
  description: string;
  hashtags: string[];
  startMs: number;
  endMs: number;
  /** Whether captions were burned in at export. Undefined when not recorded. */
  captions?: boolean;
  /** Public RSS GUID of the parent episode, when the history knows it. */
  rssGuid?: string | null;
}

export interface SavedShort {
  candidateId: string;
  versionId: string;
  latestVersionId: string;
  videoId: string;
  manifestId: string;
  textId: string;
  reused: boolean;
  target: DriveTarget;
}

/** The finished video cannot be delivered for posting. Candidate saving is still allowed. */
export class DeliveryBlockedError extends Error {
  constructor(readonly reasons: string[]) {
    super("投稿用に納品できません。" + reasons.join(""));
  }
}

interface DriveFile {
  id: string;
  name?: string;
  mimeType?: string;
  parents?: string[];
  trashed?: boolean;
  createdTime?: string;
  appProperties?: Record<string, string>;
  capabilities?: { canAddChildren?: boolean };
}
// `text` was added in A05-SHORT-R1. Reservations written before it lack the key.
interface ReservedIds { video: string; manifest: string; text?: string }
type Role = "video" | "manifest" | "text";

export async function blobDigest(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  let digest = BLOB_DIGESTS.get(blob);
  if (!digest) {
    const hash = sha256.create();
    const reader = blob.stream().getReader();
    try {
      for (;;) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        hash.update(value);
      }
      signal.throwIfAborted();
      digest = bytesToHex(hash.digest());
      BLOB_DIGESTS.set(blob, digest);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  return digest;
}

export async function candidateIdentity(source: Blob, startMs: number, endMs: number, signal: AbortSignal) {
  const digest = await blobDigest(source, signal);
  return bytesToHex(sha256(utf8ToBytes(`short-v1:${digest}:${startMs}:${endMs}`)));
}

export async function versionIdentity(clip: DriveShort, signal: AbortSignal) {
  const digest = await blobDigest(clip.blob, signal);
  const content = JSON.stringify(["short-version-v1", digest, clip.blob.type, clip.title, clip.description, clip.hashtags, ...(clip.parent ? [[clip.parent.episodeId, clip.parent.title, clip.parent.number]] : [])]);
  return bytesToHex(sha256(utf8ToBytes(content)));
}

export class DriveSaveError extends Error {
  constructor(readonly status: number, message?: string) {
    super(message ?? (status === 401 ? "Google認証の有効期限が切れました。再接続して再試行してください。"
      : status === 403 ? "保存先への書き込み権限・Google CloudのAPI設定・利用枠を確認してください。"
      : status === 429 ? "Google Driveの利用枠に達しました。時間をおいて再試行してください。"
      : status === 0 ? "通信が中断されました。再試行できます。"
      : `Google Driveとの通信に失敗しました（HTTP ${status}）。`));
  }
}

async function driveFetch(path: string, token: string, signal?: AbortSignal) {
  return fetch(path, { headers: { Authorization: `Bearer ${token}` }, signal, cache: "no-store" });
}

export async function verifyCandidateFolder(token: string, signal?: AbortSignal, folderId = CANDIDATE_FOLDER_ID) {
  const url = new URL(`${DRIVE}/files/${encodeURIComponent(folderId)}`);
  url.search = new URLSearchParams({ fields: "id,mimeType,trashed,capabilities(canAddChildren)", supportsAllDrives: "true" }).toString();
  const res = await driveFetch(url.toString(), token, signal);
  if (res.status === 404) return false; // Folder not granted to this drive.file app yet.
  if (!res.ok) throw new DriveSaveError(res.status);
  const folder: DriveFile = await res.json();
  if (folder.id !== folderId || folder.mimeType !== "application/vnd.google-apps.folder" ||
      folder.trashed || !folder.capabilities?.canAddChildren) {
    throw new DriveSaveError(403, "指定フォルダに保存できるGoogleアカウントで接続してください。");
  }
  return true;
}

async function openReservations(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("studio-drive-ids", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("ids");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error("重複防止用の端末保存を利用できません。"));
  });
}

/** Atomic per origin: tabs reserve the same IDs before any write to Drive. */
async function reserveIds(key: string, proposed: ReservedIds): Promise<ReservedIds> {
  const db = await openReservations();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("ids", "readwrite");
      const store = tx.objectStore("ids");
      const lookup = store.get(key);
      let ids: ReservedIds;
      lookup.onsuccess = () => {
        const prior = lookup.result as ReservedIds | undefined;
        ids = { ...proposed, ...prior };
        if (!prior || (!prior.text && ids.text)) store.put(ids, key);
      };
      tx.oncomplete = () => resolve(ids);
      tx.onabort = () => reject(new Error("重複防止用の保存に失敗しました。"));
    });
  } finally { db.close(); }
}

async function listSaved(token: string, id: string, signal: AbortSignal, folder = CANDIDATE_FOLDER_ID, property = "candidateId") {
  const entries = new Map<string, Partial<Record<Role, DriveFile>>>();
  const url = new URL(`${DRIVE}/files`);
  url.search = new URLSearchParams({
    q: `'${folder}' in parents and trashed = false and appProperties has { key='${property}' and value='${id}' }`,
    fields: "nextPageToken,files(id,name,mimeType,appProperties,createdTime)",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
    pageSize: "100",
  }).toString();
  do {
    const res = await driveFetch(url.toString(), token, signal);
    if (!res.ok) throw new DriveSaveError(res.status);
    const { files, nextPageToken }: { files: DriveFile[]; nextPageToken?: string } = await res.json();
    for (const f of files) {
      if (f.appProperties?.[property] !== id) continue;
      const role = f.appProperties?.studioRole;
      if (role !== "video" && role !== "manifest" && role !== "text") continue;
      const version = f.appProperties?.versionId;
      // Legacy files have no verifiable content identity. Leave them in Drive.
      if (!version) continue;
      const pair = entries.get(version) ?? {};
      if (pair[role] && pair[role]?.id !== f.id) {
        throw new Error("Driveに同じ候補・版IDのファイルが複数あります。管理担当者に確認してください。");
      }
      pair[role] = f;
      entries.set(version, pair);
    }
    if (!nextPageToken) break;
    url.searchParams.set("pageToken", nextPageToken);
  } while (true);
  return entries;
}

function latestVersion(versions: Awaited<ReturnType<typeof listSaved>>, fallback: string) {
  let latestTime = -Infinity;
  let latest = fallback;
  for (const [version, pair] of versions) {
    if (!pair.video || !pair.manifest) continue;
    const time = Date.parse(pair.manifest.createdTime ?? "");
    if (time > latestTime || (time === latestTime && version > latest)) {
      latestTime = time;
      latest = version;
    }
  }
  return latest;
}

async function readReservation(key: string): Promise<ReservedIds | undefined> {
  const db = await openReservations();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction("ids").objectStore("ids").get(key);
      req.onsuccess = () => resolve(req.result as ReservedIds | undefined);
      req.onerror = () => reject(new Error("重複防止用の保存を確認できません。"));
    });
  } finally { db.close(); }
}

async function newIds(token: string, signal: AbortSignal): Promise<Required<ReservedIds>> {
  const res = await driveFetch(`${DRIVE}/files/generateIds?count=3&space=drive&type=files`, token, signal);
  if (!res.ok) throw new DriveSaveError(res.status);
  const { ids } = await res.json() as { ids?: string[] };
  if (!ids?.[0] || !ids[1] || !ids[2] || new Set(ids.slice(0, 3)).size !== 3) throw new Error("Driveの予約IDを取得できませんでした。");
  return { video: ids[0], manifest: ids[1], text: ids[2] };
}

function putUpload(url: string, token: string, body: Blob, signal: AbortSignal, progress: (fraction: number) => void) {
  return new Promise<number>((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.setRequestHeader("Content-Type", body.type);
    xhr.upload.onprogress = event => { if (event.lengthComputable) progress(event.loaded / event.total); };
    xhr.onload = () => resolve(xhr.status);
    xhr.onerror = () => reject(new DriveSaveError(0));
    xhr.onabort = () => reject(new DOMException("中断しました", "AbortError"));
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    xhr.send(body);
  });
}

type VersionKey = { candidateId: string; versionId: string };

async function verifyUploaded(token: string, id: string, key: VersionKey, role: Role, signal: AbortSignal, folder: string) {
  const res = await driveFetch(`${DRIVE}/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=${FIELDS}`, token, signal);
  if (!res.ok) throw new DriveSaveError(res.status);
  const file: DriveFile = await res.json();
  if (file.id !== id || file.trashed || !file.parents?.includes(folder) ||
      file.appProperties?.candidateId !== key.candidateId || file.appProperties?.versionId !== key.versionId ||
      file.appProperties?.studioRole !== role) {
    throw new Error("保存ファイルと候補の対応を確認できません。Driveの投稿候補フォルダを確認してください。");
  }
  return file;
}

async function upload(token: string, id: string, key: VersionKey, role: Role, name: string, body: Blob,
  signal: AbortSignal, progress: (fraction: number) => void, folder: string, extra: Record<string, string>) {
  await uploadDriveBlob(token, { id, name, parents: [folder], appProperties: { ...key, ...extra, studioRole: role } },
    body, signal, progress);
  return verifyUploaded(token, id, key, role, signal, folder);
}

export async function uploadDriveBlob(token: string, metadata: {
  id: string; name: string; parents: string[]; appProperties: Record<string, string>;
}, body: Blob, signal: AbortSignal, progress: (fraction: number) => void) {
  const res = await fetch(`${UPLOAD}?uploadType=resumable&supportsAllDrives=true`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
      "X-Upload-Content-Type": body.type, "X-Upload-Content-Length": String(body.size) },
    body: JSON.stringify({ ...metadata, mimeType: body.type }),
    signal,
  });
  if (res.status !== 409) {
    if (!res.ok) throw new DriveSaveError(res.status);
    const location = res.headers.get("Location");
    if (!location) throw new Error("Driveからアップロード先が返りませんでした。");
    const url = new URL(location);
    if (url.protocol !== "https:" || !["www.googleapis.com", "upload.googleapis.com"].includes(url.hostname) ||
        url.port || url.username || url.password || url.pathname !== "/upload/drive/v3/files") {
      throw new Error("Driveのアップロード先を確認できませんでした。");
    }
    const status = await putUpload(url.toString(), token, body, signal, progress);
    if (![200, 201, 409].includes(status)) throw new DriveSaveError(status);
  }
}

async function downloadDriveFile(token: string, id: string, signal: AbortSignal) {
  const res = await driveFetch(`${DRIVE}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, token, signal);
  if (!res.ok) throw new DriveSaveError(res.status);
  return res.blob();
}

export async function saveShortToDrive(options: {
  token: string; project: string; source: Blob; clip: DriveShort; signal: AbortSignal;
  onProgress: (stage: string, fraction: number) => void;
  /** Defaults to the candidate folder, which never approves publication. */
  target?: DriveTarget;
  now?: () => Date;
}): Promise<SavedShort> {
  const { token, project, source, signal, onProgress } = options;
  const target = options.target ?? "candidate";
  const folder = folderOf(target);
  const posting = target === "posting";
  const clip = { ...options.clip, description: withParentTitle(options.clip.description, options.clip.parent) };
  onProgress("候補と版を確認中", 0);
  // Read the finished file before anything is written: posting stops here when it does not fit.
  const videoSpec = await probeShortVideo(clip.blob);
  if (posting) {
    const reasons = postingFitness(videoSpec);
    if (reasons.length) throw new DeliveryBlockedError(reasons);
  }
  const candidateId = await candidateIdentity(source, clip.startMs, clip.endMs, signal);
  const versionId = await versionIdentity(clip, signal);
  const videoSha256 = await blobDigest(clip.blob, signal);
  const key = { candidateId, versionId };
  // Posting files carry the video hash so a caption-only revision of the same video is recognised.
  const extra: Record<string, string> = posting ? { videoSha256, deliveryKind: "posting" } : {};
  const save = async (): Promise<SavedShort> => {
    onProgress(posting ? "納品済みか確認中" : "保存済みか確認中", 0.03);
    const versions = await listSaved(token, candidateId, signal, folder);
    const found = versions.get(versionId) ?? {};
    if (found.video && found.manifest && found.text) {
      onProgress(posting ? "納品済み" : "保存済み", 1);
      return { ...key, latestVersionId: latestVersion(versions, versionId), videoId: found.video.id, manifestId: found.manifest.id,
        textId: found.text.id, reused: true, target };
    }
    if (found.manifest && !found.video) throw new Error("投稿情報だけが残っています。Driveで元動画の状態を確認してください。");
    if (posting) {
      // A complete set is one with its manifest. Another complete version of the same cut, or the
      // same video bytes under another version, would be posted twice. Incomplete sets are not posted.
      const other = [...versions].find(([version, set]) => version !== versionId && set.manifest);
      if (other) throw new DeliveryBlockedError([`同じ切り抜きの別の版（${other[0].slice(0, 12)}）が納品済みです。重複投稿を防ぐため納品を止めました。差し替えはA04に依頼してください。`]);
      const sameVideo = [...await listSaved(token, videoSha256, signal, folder, "videoSha256")]
        .find(([version, set]) => version !== versionId && set.manifest);
      if (sameVideo) throw new DeliveryBlockedError([`同じ動画が投稿文違いの版（${sameVideo[0].slice(0, 12)}）で納品済みです。重複投稿を防ぐため納品を止めました。`]);
    }
    const reservationKey = JSON.stringify([project, folder, candidateId, versionId]);
    let ids = await readReservation(reservationKey);
    if (!ids?.text) {
      // Older reservations hold only video and manifest. Keep those and add a text ID.
      const proposed = await newIds(token, signal);
      ids = await reserveIds(reservationKey, {
        video: found.video?.id ?? proposed.video, manifest: found.manifest?.id ?? proposed.manifest, text: found.text?.id ?? proposed.text,
      });
    }
    const videoId = found.video?.id ?? ids.video;
    const manifestId = found.manifest?.id ?? ids.manifest;
    const textId = found.text?.id ?? ids.text!;
    const title = clip.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 50) || "short";
    const filename = `${candidateId.slice(0, 12)}-${versionId.slice(0, 12)}-${title}`;
    const ext = clip.blob.type === "video/mp4" ? "mp4" : "webm";
    let videoFile = found.video;
    if (!videoFile) {
      onProgress(posting ? "動画を納品中" : "動画を保存中", 0.05);
      videoFile = await upload(token, videoId, key, "video", `${filename}.${ext}`, clip.blob, signal,
        progress => onProgress(posting ? "動画を納品中" : "動画を保存中", 0.05 + 0.8 * progress), folder, extra);
    }
    const videoName = videoFile.name ?? `${filename}.${ext}`;
    const candidate: ShortManifest = {
      schemaVersion: 2, ...key, status: "pending_owner_approval",
      title: clip.title, description: clip.description, hashtags: clip.hashtags, ...(clip.parent ? { parent: clip.parent } : {}),
      video: { driveFileId: videoId, filename: videoName, mimeType: videoFile.mimeType ?? clip.blob.type },
      range: { startMs: clip.startMs, endMs: clip.endMs },
      ...deliveryDetails({
        files: { video: videoName, manifest: `${filename}.json`, text: `${filename}.txt` },
        parent: clip.parent, rssGuid: clip.rssGuid, range: { startMs: clip.startMs, endMs: clip.endMs },
        videoSpec, captions: clip.captions,
      }),
      videoSha256,
    };
    // A retry keeps the delivery time the TXT already states, so the TXT and the JSON agree.
    const deliveredAt = found.text?.appProperties?.deliveredAt ?? (options.now?.() ?? new Date()).toISOString();
    const manifest = posting ? postingDetails(candidate, {
      kind: "posting", folderId: folder, folderName: POSTING_FOLDER_NAME,
      deliveredAt, decision: DELIVERY_DECISION, videoSha256,
      text: { driveFileId: textId, filename: `${filename}.txt` },
    }) : candidate;
    signal.throwIfAborted();
    // The manifest is written last: its presence marks a complete version.
    let textFile = found.text;
    let textSha256: string;
    if (!textFile) {
      onProgress("投稿用TXTを保存中", 0.9);
      const text = new Blob([shortPostText(manifest)], { type: "text/plain" });
      textSha256 = await blobDigest(text, signal);
      textFile = await upload(token, textId, key, "text", `${filename}.txt`, text, signal, () => {}, folder,
        posting ? { ...extra, deliveredAt } : extra);
    } else {
      // The hash in the JSON is of the TXT bytes in Drive, as A04 will read them.
      textSha256 = posting ? await blobDigest(await downloadDriveFile(token, textFile.id, signal), signal) : "";
    }
    if (posting) manifest.delivery!.text.sha256 = textSha256;
    let manifestFile = found.manifest;
    if (!manifestFile) {
      onProgress("投稿情報を保存中", 0.95);
      manifestFile = await upload(token, manifestId, key, "manifest", `${filename}.json`, new Blob(
        [JSON.stringify(manifest, null, 2)], { type: "application/json" },
      ), signal, () => {}, folder, extra);
    }
    versions.set(versionId, { video: videoFile, manifest: manifestFile, text: textFile });
    onProgress(posting ? "納品完了" : "保存完了", 1);
    return { ...key, latestVersionId: latestVersion(versions, versionId), videoId, manifestId, textId, reused: false, target };
  };
  // IDB reserves the same IDs even without Web Locks (e.g. older iOS).
  return navigator.locks
    ? navigator.locks.request(`studio-drive:${folder}:${candidateId}`, { signal }, save)
    : save();
}
