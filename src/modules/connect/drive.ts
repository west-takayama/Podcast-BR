import { blobDigest, DriveSaveError, uploadDriveBlob } from "../../lib/driveSave";
import { parseInstruction, type Instruction } from "./contract";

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
    async list(executor: string) {
      const ids: string[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page++) {
        const query = new URLSearchParams({
          q: `'${folderId}' in parents and trashed = false and mimeType = 'application/json' and name contains 'connect-instruction-'`,
          fields: "nextPageToken,files(id,name)", orderBy: "modifiedTime desc", pageSize: "100",
          ...(pageToken ? { pageToken } : {}),
        });
        const response = await get("/files?" + query);
        if (!response.ok) throw new DriveSaveError(response.status);
        const result = await response.json() as { files?: { id: string; name: string }[]; nextPageToken?: string };
        ids.push(...(result.files ?? []).filter(item => /^connect-instruction-.*\.json$/.test(item.name)).map(item => item.id));
        pageToken = result.nextPageToken;
        if (!pageToken) break;
      }
      const entries = new Map<string, { fileId: string; instruction: Instruction }>();
      const duplicates = new Set<string>();
      let skipped = 0;
      for (const id of new Set(ids)) {
        try {
          const value = await this.read(id);
          if (value.executorId !== executor) continue;
          if (entries.has(value.jobId)) duplicates.add(value.jobId);
          else entries.set(value.jobId, { fileId: id, instruction: value });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof DriveSaveError && (error.status === 401 || error.status === 429 || error.status >= 500)) throw error;
          skipped++;
        }
      }
      return { jobs: [...entries.values()].filter(value => !duplicates.has(value.instruction.jobId)), skipped: skipped + duplicates.size, partial: !!pageToken };
    },
    async downloadAudio(id: string, sha256: string, storageName: string) {
      const info = await fileInfo(id);
      const types: Record<string, string> = { "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav" };
      const ext = info?.mimeType ? types[info.mimeType] : undefined;
      if (!info || info.trashed || !info.parents?.includes(folderId) || !ext || !Number(info.size) || info.sha256Checksum !== sha256) {
        throw new Error("Drive音源の権限・形式・SHA-256を確認してください。見えないファイルはPickerで許可できます。");
      }
      const dir = await navigator.storage.getDirectory();
      try {
        const cached = await (await dir.getFileHandle(storageName)).getFile();
        if (await blobDigest(cached, signal) === sha256) return new File([cached], "source." + ext, { type: info.mimeType });
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error;
      }
      const response = await get("/files/" + encodeURIComponent(id) + "?alt=media&supportsAllDrives=true");
      if (!response.ok) throw new DriveSaveError(response.status);
      if (!response.body) throw new Error("Drive音源を読み込めません。");
      const handle = await dir.getFileHandle(storageName, { create: true });
      try {
        await response.body.pipeTo(await handle.createWritable(), { signal });
        const file = await handle.getFile();
        if (String(file.size) !== info.size || await blobDigest(file, signal) !== sha256) throw new Error("取得した音源のSHA-256が一致しません。");
        return new File([file], "source." + ext, { type: info.mimeType });
      } catch (error) {
        await dir.removeEntry(storageName).catch(() => {});
        throw error;
      }
    },
    async reserve() {
      const response = await get("/files/generateIds?count=1&space=drive&type=files");
      if (!response.ok) throw new DriveSaveError(response.status);
      const { ids } = await response.json() as { ids?: string[] };
      if (!ids?.[0]) throw new Error("DriveファイルIDを予約できません。");
      return ids[0];
    },
    async save(id: string, jobId: string, key: string, body: Blob, progress: (fraction: number) => void, publisher: Record<string, string> = {}) {
      const sha256 = await blobDigest(body, signal);
      const appProperties = { connectJob: jobId, connectOutput: key, sha256, ...publisher };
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
