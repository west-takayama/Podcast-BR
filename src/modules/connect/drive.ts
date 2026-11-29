import { blobDigest, DriveSaveError, uploadDriveBlob } from "../../lib/driveSave";
import { parseInstruction } from "./contract";

const API = "https://www.googleapis.com/drive/v3";
const params = "supportsAllDrives=true&fields=id,parents,trashed,mimeType,size,sha256Checksum,appProperties";
type FileInfo = { id: string; parents?: string[]; trashed?: boolean; mimeType?: string; size?: string;
  sha256Checksum?: string; appProperties?: Record<string, string> };

export function connectDrive(folderId: string, token: string, signal: AbortSignal) {
  const get = (path: string) => fetch(API + path, { headers: { Authorization: "Bearer " + token }, signal, cache: "no-store" });
  const fileInfo = async (id: string): Promise<FileInfo | undefined> => {
    const response = await get("/files/" + encodeURIComponent(id) + "?" + params);
    if (response.status === 404) return;
    if (!response.ok) throw new DriveSaveError(response.status);
    return response.json();
  };

  return {
    async read(id: string) {
      const info = await fileInfo(id);
      if (!info || info.trashed || !info.parents?.includes(folderId) ||
          info.mimeType !== "application/json" || !Number(info.size) || Number(info.size) > 32768) {
        throw new Error("CONNECTフォルダにある32KB以下の指示JSONを選択してください。");
      }
      const response = await get("/files/" + encodeURIComponent(id) + "?alt=media&supportsAllDrives=true");
      if (!response.ok) throw new DriveSaveError(response.status);
      const data = await response.blob();
      if (data.size > 32768) throw new Error("指示JSONが大きすぎます。");
      return parseInstruction(JSON.parse(await data.text()));
    },
    async reserve() {
      const response = await get("/files/generateIds?count=1&space=drive&type=files");
      if (!response.ok) throw new DriveSaveError(response.status);
      const { ids } = await response.json() as { ids?: string[] };
      if (!ids?.[0]) throw new Error("DriveファイルIDを予約できません。");
      return ids[0];
    },
    async save(id: string, jobId: string, key: string, body: Blob, progress: (fraction: number) => void) {
      const sha256 = await blobDigest(body, signal);
      const appProperties = { connectJob: jobId, connectOutput: key, sha256 };
      const verify = (info?: FileInfo) => {
        if (!info || info.id !== id || info.trashed || !info.parents?.includes(folderId) ||
            info.size !== String(body.size) || info.mimeType !== body.type || info.sha256Checksum !== sha256 ||
            Object.entries(appProperties).some(([name, value]) => info.appProperties?.[name] !== value)) {
          throw new Error("Driveの保存内容とジョブの対応を確認できません。");
        }
      };
      const existing = await fileInfo(id);
      if (existing) verify(existing);
      else {
        const ext = body.type === "application/json" ? "json" : body.type === "video/webm" ? "webm" : "mp4";
        await uploadDriveBlob(token, { id, name: `connect-${jobId}-${key}.${ext}`, parents: [folderId], appProperties },
          body, signal, progress);
        verify(await fileInfo(id));
      }
      return { driveFileId: id, sha256, bytes: body.size, mime: body.type };
    },
  };
}
