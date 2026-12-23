// クラウド投稿エンジンとの受け渡し(STUDIO 側)。読むのは状態ファイル、書くのは操作と投稿セットだけ。
// 権限は従来どおり drive.file。最初に一度だけ、状態ファイルと書き込み先フォルダを選ぶ。
import { DriveSaveError, uploadDriveBlob } from "../../lib/driveSave";
import { chooseDriveItem, loadDriveLibraries, type DriveConfig } from "../../lib/driveOAuth";
import { commandSchema, parseStatus, type CommandBody, type EngineCache, type EngineStatus, type Network, type PostInstruction } from "./engineContract";

const FILES = "https://www.googleapis.com/drive/v3/files";
const MULTIPART = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id";
const LINK = "studio-engine-link", CACHE = "studio-engine-cache";

export type EngineLink = { statusId: string; granted: string[] };
const readJson = <T>(key: string): T | undefined => { try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined; } catch { return undefined; } };
const writeJson = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 端末に残せなくても、画面の操作は続けられる */ } };
export const readLink = () => readJson<EngineLink>(LINK);

/** 前回読んだ状態の控え。二重投稿の確認と経営分析に使う。 */
export const cachedEngine = () => readJson<EngineCache>(CACHE);
const remember = (status: EngineStatus) => writeJson(CACHE, { env: status.env, generatedAt: status.generatedAt, commands: status.folders.commands,
  jobs: status.jobs.map(({ network, sha256, state, at }) => ({ network, sha256, state, at })) } satisfies EngineCache);

export async function linkEngine(config: DriveConfig, token: string, signal: AbortSignal): Promise<EngineLink> {
  await loadDriveLibraries();
  const statusId = await chooseDriveItem(config, token, signal, { folder: false, title: "engine-status.json を選んでください。", query: "engine-status" });
  const link = { statusId, granted: readLink()?.statusId === statusId ? readLink()!.granted : [] };
  await loadStatus(link, token, signal);
  writeJson(LINK, link);
  return link;
}

export async function loadStatus(link: EngineLink, token: string, signal: AbortSignal): Promise<EngineStatus> {
  const response = await fetch(`${FILES}/${encodeURIComponent(link.statusId)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal });
  if (!response.ok) throw new DriveSaveError(response.status, response.status === 404 ? "状態ファイルを開けません。engine-status.json を選び直してください。" : undefined);
  const status = parseStatus(await response.json().catch(() => null));
  remember(status);
  return status;
}

/** 書き込み先のフォルダは、状態ファイルに書かれたIDと一致するものだけを受け付ける。 */
async function grant(link: EngineLink, folderId: string, name: string, config: DriveConfig, token: string, signal: AbortSignal) {
  if (!folderId) throw new Error(`「${name}」フォルダが投稿エンジンに設定されていません。`);
  if (link.granted.includes(folderId)) return;
  await loadDriveLibraries();
  await chooseDriveItem(config, token, signal, { folder: true, title: `投稿エンジンの「${name}」フォルダを選択してください。`, allowedId: folderId });
  link.granted.push(folderId);
  writeJson(LINK, link);
}
async function putJson(token: string, folder: string, name: string, value: unknown, signal: AbortSignal) {
  const boundary = `studio-${crypto.randomUUID()}`;
  const part = (type: string, body: unknown) => `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\n\r\n${JSON.stringify(body)}\r\n`;
  // 1回の通信で中身ごと作る。途中の状態がエンジンから見えることはない。
  const response = await fetch(MULTIPART, { method: "POST", signal, headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
    body: part("application/json", { name, parents: [folder], mimeType: "application/json" }) + part("application/json", value) + `--${boundary}--` });
  if (!response.ok) throw new DriveSaveError(response.status);
}

export type Access = { link: EngineLink; status: EngineStatus; config: DriveConfig; token: string; signal: AbortSignal };
export async function sendCommand({ link, status, config, token, signal }: Access, body: CommandBody) {
  await grant(link, status.folders.commands, "操作", config, token, signal);
  const id = crypto.randomUUID();
  await putJson(token, status.folders.commands, `command-${id}.json`, { schema: commandSchema, id, issuedAt: new Date().toISOString(), env: status.env, ...body }, signal);
}

/** STUDIO から手渡したことを本番のエンジンへ知らせ、同じ素材が自動でも出るのを防ぐ。伝えられたかどうかを返す。 */
export async function claimOutside(network: Network, sha256: string, at: string, token: string, signal: AbortSignal): Promise<"sent" | "none" | "failed"> {
  const cache = cachedEngine(), link = readLink();
  if (!link || cache?.env !== "live") return "none";
  if (!link.granted.includes(cache.commands)) return "failed";
  const id = crypto.randomUUID();
  try {
    await putJson(token, cache.commands, `command-${id}.json`, { schema: commandSchema, id, issuedAt: new Date().toISOString(), env: "live", type: "claim", network, sha256, at, note: "STUDIOから手渡し" }, signal);
    return "sent";
  } catch { return "failed"; }
}

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, "0")).join("");
export const digestOf = async (blob: Blob) => hex(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));

/**
 * 漫画・画像を 4:5 の JPEG に整える。Instagram の公式APIは 4:5〜1.91:1 の JPEG しか受け付けず、
 * いまの漫画(PNG・3:4)はそのままでは送れない。**切り抜かず、左右に余白を足す**ので、コマは欠けない。
 */
export async function fitImage(file: Blob): Promise<{ blob: Blob; width: number; height: number; changed: boolean }> {
  const image = await createImageBitmap(file);
  try {
    const ratio = image.width / image.height, inside = ratio >= 0.8 && ratio <= 1.91;
    if (file.type === "image/jpeg" && inside && file.size <= 8 * 1024 * 1024 && image.width <= 1440) return { blob: file, width: image.width, height: image.height, changed: false };
    const width = Math.min(1440, ratio < 0.8 ? Math.ceil(image.height * 0.8) : image.width);
    const height = Math.max(Math.ceil(width / 1.91), Math.min(Math.floor(width / 0.8), Math.round(ratio < 0.8 ? width / 0.8 : width / ratio)));
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    const fit = Math.min(width / image.width, height / image.height), w = image.width * fit, h = image.height * fit;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
    for (const quality of [0.95, 0.9, 0.8]) {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= 8 * 1024 * 1024) return { blob, width, height, changed: true };
    }
    throw new Error("画像を8MB以下にできませんでした。");
  } finally { image.close(); }
}

/** 素材 → 指示書の順に置く。指示書が最後なので、途中で切れても半端な投稿セットにはならない。 */
export async function sendPostSet({ link, status, config, token, signal }: Access, post: Omit<PostInstruction, "schema" | "media">,
  media: { blob: Blob; width?: number; height?: number; durationMs?: number } | null, onProgress: (fraction: number) => void) {
  await grant(link, status.folders.intake, "受付", config, token, signal);
  let entry: PostInstruction["media"] = null;
  if (media) {
    const sha256 = await digestOf(media.blob), extension = ({ "image/jpeg": "jpg", "image/png": "png", "video/mp4": "mp4" } as Record<string, string>)[media.blob.type];
    if (!extension) throw new Error("MP4・JPEG・PNG を選んでください。");
    const reply = await fetch(`${FILES}/generateIds?count=1&space=drive&type=files`, { headers: { Authorization: `Bearer ${token}` }, signal });
    if (!reply.ok) throw new DriveSaveError(reply.status);
    const filename = `${post.postId}-${sha256.slice(0, 8)}.${extension}`;
    await uploadDriveBlob(token, { id: (await reply.json()).ids[0], name: filename, parents: [status.folders.intake], appProperties: { studioRole: "engine-media" } }, media.blob, signal, onProgress);
    entry = { filename, sha256, mimeType: media.blob.type, width: media.width, height: media.height, durationMs: media.durationMs };
  }
  await putJson(token, status.folders.intake, `${post.postId}.post.json`, { schema: "bridge-radio.post.v1", ...post, media: entry }, signal);
}
