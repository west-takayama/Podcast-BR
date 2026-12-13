import { blobDigest, DriveSaveError, uploadDriveBlob } from "../../lib/driveSave";
import { ConnectFailure, type ConnectStage } from "./failure";
import { parseInstruction, type Instruction } from "./contract";

const API = "https://www.googleapis.com/drive/v3";
const params = "supportsAllDrives=true&fields=id,name,parents,trashed,mimeType,size,sha256Checksum,appProperties";
type FileInfo = { id: string; name?: string; parents?: string[]; trashed?: boolean; mimeType?: string; size?: string;
  sha256Checksum?: string; appProperties?: Record<string, string> };

const reportName = /^connect-.*-(?:started|result|failure(?:-[A-Za-z0-9_-]+)?|short-\d+-manifest)\.json$/i;
const instructionName = (name: string) => /^connect-instruction-.*\.json$/i.test(name) && !reportName.test(name);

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
      if (!info || (info.name && reportName.test(info.name)) || info.trashed || !info.parents?.includes(folderId) ||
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
        ids.push(...(result.files ?? []).filter(item => instructionName(item.name)).map(item => item.id));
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
    async downloadAudio(id: string, sha256: string, storageName: string, stage: (value: ConnectStage) => void) {
      stage("source-access");
      const noAccess = () => new ConnectFailure("source-access-required", "指示のDrive音源を読み取れません。Pickerで指定音源を許可してください。");
      const info = await fileInfo(id).catch(error => {
        if (error instanceof DriveSaveError && error.status === 403) throw noAccess();
        throw error;
      });
      if (!info || info.trashed) throw noAccess();
      if (!info.parents?.includes(folderId)) throw new ConnectFailure("source-outside-folder", "指定音源がCONNECTフォルダにありません。");
      const types: Record<string, string> = { "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav",
        "audio/x-wav": "wav", "audio/wave": "wav", "audio/vnd.wave": "wav" };
      const extension = info.name?.match(/\.(mp3|wav)$/i)?.[1].toLowerCase();
      const ext = types[info.mimeType ?? ""] ?? (info.mimeType === "application/octet-stream" ? extension : undefined);
      const size = Number(info.size);
      if (!ext || !Number.isSafeInteger(size) || size < 1) {
        throw new ConnectFailure("source-format", "空でないMP3またはWAVを指定してください。");
      }
      stage("source-hash");
      if (info.sha256Checksum && info.sha256Checksum !== sha256) {
        throw new ConnectFailure("source-hash-mismatch", "Drive音源のSHA-256が指示と一致しません。");
      }
      const type = ext === "mp3" ? "audio/mpeg" : "audio/wav";
      const checkedFile = async (file: Blob) => {
        stage("source-hash");
        if (file.size !== size || await blobDigest(file, signal) !== sha256) {
          throw new ConnectFailure("source-hash-mismatch", "取得した音源の容量またはSHA-256が一致しません。");
        }
        return new File([file], "source." + ext, { type });
      };
      const fetchAudio = async () => {
        stage("source-download");
        const response = await get("/files/" + encodeURIComponent(id) + "?alt=media&supportsAllDrives=true");
        if ([403, 404].includes(response.status)) throw noAccess();
        if (!response.ok) throw new DriveSaveError(response.status);
        return response;
      };

      const readSmall = async (response: Response) => {
        stage("source-download");
        if (size > 32 * 1024 * 1024) {
          await response.body?.cancel().catch(() => {});
          stage("source-storage");
          throw new ConnectFailure("source-stream-unavailable", "この端末では長尺音源の一時保存を利用できません。");
        }
        return checkedFile(await response.blob());
      };
      stage("source-storage");
      const dir = await navigator.storage?.getDirectory?.();
      if (!dir) return readSmall(await fetchAudio());
      try {
        const cached = await (await dir.getFileHandle(storageName)).getFile();
        return await checkedFile(cached);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "NotFoundError") &&
            !(error instanceof ConnectFailure && error.code === "source-hash-mismatch")) throw error;
      }

      const response = await fetchAudio();
      stage("source-storage");
      const handle = await dir.getFileHandle(storageName, { create: true });
      // Write chunks explicitly to avoid relying on Safari's stream/sink interoperability.
      if (typeof handle.createWritable !== "function" || !response.body) {
        await dir.removeEntry(storageName).catch(() => {});
        stage("source-download");
        return readSmall(response);
      }
      let writer: FileSystemWritableFileStream | undefined;
      const reader = response.body.getReader();
      try {
        writer = await handle.createWritable();
        for (;;) {
          stage("source-download");
          signal.throwIfAborted();
          const chunk = await reader.read();
          if (chunk.done) break;
          stage("source-storage");
          await writer.write(chunk.value);
        }
        stage("source-storage");
        await writer.close();
        writer = undefined;
        return await checkedFile(await handle.getFile());
      } catch (error) {
        await writer?.abort().catch(() => {});
        await dir.removeEntry(storageName).catch(() => {});
        throw error;
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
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
        const ext = body.type === "application/json" ? "json" : body.type === "text/plain" ? "txt" : body.type === "video/webm" ? "webm" : body.type === "audio/mpeg" ? "mp3" : "mp4";
        await uploadDriveBlob(token, { id, name: `connect-${jobId}-${key}.${ext}`, parents: [folderId], appProperties },
          body, signal, progress);
        verify(await fileInfo(id));
      }
      return { driveFileId: id, sha256, bytes: body.size, mime: body.type };
    },
  };
}
