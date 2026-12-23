import type { TranscriptSegment } from "./gemini";
import { parseTimestamp } from "./timecode";

const driveFiles = "https://www.googleapis.com/drive/v3/files";
const maxBytes = 2 * 1024 * 1024;

export function transcriptGuid(value: string): string | undefined {
  const id = value.trim().toLowerCase();
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? id : undefined;
}

export function parseSavedTranscript(body: string, guid: string, durationSec: number): TranscriptSegment[] {
  const lines = body.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const id = /^エピソードID[:：]\s*(.+)$/.exec(lines[0])?.[1];
  if (!id || !transcriptGuid(guid) || transcriptGuid(id) !== transcriptGuid(guid)) {
    throw new Error("文字起こしのエピソードGUIDが一致しません。");
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error("履歴に音源の長さが必要です。");
  const segments: TranscriptSegment[] = [];
  let previous = -1;
  let last = 0;
  const stamp = "\\d{2,}:\\d{2}:\\d{2}\\.\\d{3}";
  const cue = new RegExp(`^\\[(${stamp}) - (${stamp})\\]\\s+(.+)$`);
  for (const line of lines.slice(1)) {
    if (!line.trim() || (!segments.length && /^(?:タイトル[:：]|配信日[:：]|P17 DriveファイルID[:：]|未校正)/.test(line))) continue;
    const match = cue.exec(line.trim());
    if (!match) throw new Error("文字起こしの時刻付き行を読み取れません。");
    const [, time, end, text] = match;
    const startMs = parseTimestamp(time)!;
    const endMs = parseTimestamp(end)!;
    if ([time, end].some(value => /:[6-9]\d/.test(value)) || startMs < previous ||
        endMs <= startMs || endMs > (durationSec + 2) * 1000) throw new Error("文字起こしの時間軸が履歴の音源と一致しません。");
    previous = startMs;
    last = Math.max(last, endMs);
    segments.push({ time, speaker: "", text });
  }
  if (!segments.length || parseTimestamp(segments[0].time)! > 30_000 || last < Math.max(durationSec * 0.95, durationSec - 30) * 1000) {
    throw new Error("全文として使える範囲の発言を確認できません。");
  }
  return segments;
}

interface TranscriptFile { id: string; name: string; mimeType: string; size?: string }

export class SavedTranscriptAccessError extends Error {}

async function driveRead(path: string, token: string, signal: AbortSignal) {
  const response = await fetch(driveFiles + path, { headers: { Authorization: `Bearer ${token}` }, signal });
  if (!response.ok) {
    if (response.status === 403 || response.status === 404) {
      throw new SavedTranscriptAccessError("Driveで文字起こしファイルを選び、アクセスを許可してください。");
    }
    throw new Error(response.status === 401 ? "Google Driveに再接続してください。"
      : "保存済み文字起こしの取得に失敗しました。");
  }
  return response;
}

export async function findSavedTranscript(guid: string, token: string, signal: AbortSignal, pickedId?: string) {
  const id = transcriptGuid(guid);
  if (!id) throw new Error("配信エピソードのGUIDを入力してください。");
  const name = `${id}.txt`;
  const fields = "id,name,mimeType,size";
  let file: TranscriptFile;
  if (pickedId) {
    file = await (await driveRead(`/${encodeURIComponent(pickedId)}?fields=${fields}`, token, signal)).json();
  } else {
    const query = new URLSearchParams({
      q: `trashed = false and name = '${name}' and mimeType = 'text/plain'`,
      fields: `nextPageToken,files(${fields})`,
      pageSize: "2",
    });
    const { files, nextPageToken }: { files: TranscriptFile[]; nextPageToken?: string } =
      await (await driveRead(`?${query}`, token, signal)).json();
    if (!files.length && !nextPageToken) return;
    if (files.length !== 1 || nextPageToken) throw new SavedTranscriptAccessError("同じGUIDの候補が複数あります。対象ファイルを選択してください。");
    file = files[0];
  }
  const size = Number(file.size);
  if (file.name !== name || file.mimeType !== "text/plain" || !Number.isSafeInteger(size) || size <= 0 || size > maxBytes) {
    throw new Error("GUIDが一致するP27-3の文字起こしTXTを選んでください。");
  }
  const blob = await (await driveRead(`/${encodeURIComponent(file.id)}?alt=media`, token, signal)).blob();
  if (blob.size > maxBytes) throw new Error("文字起こしファイルが大きすぎます。");
  return blob.text();
}
