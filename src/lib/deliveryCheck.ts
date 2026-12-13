/**
 * A04's check of a posting delivery in the posting folder (A05-SHORT-R5, A00-DEC-20261213-05).
 * It reads only what A04's Drive route returns: file ID, name, MIME type, parent, trash state and
 * file bytes. appProperties are private to STUDIO and are not used. Anything that cannot be
 * confirmed is not postable. Pure functions: the caller lists the folder and hashes the bytes.
 */

export type DriveFacts = { id: string; name: string; mimeType?: string; parentId?: string; trashed?: boolean };

export type SetVerdict =
  | { postable: true; candidateId: string; versionId: string; videoSha256: string; textSha256: string; deliveredAt: string;
      videoId: string; textId: string; manifestId: string }
  /** incomplete: still being saved. unverifiable: facts missing (e.g. an R2–R4 JSON). mismatch: facts disagree. not_approved. */
  | { postable: false; status: "incomplete" | "unverifiable" | "mismatch" | "not_approved"; reasons: string[] };

const STEM = /^([0-9a-f]{12})-([0-9a-f]{12})-.+\.(mp4|txt|json)$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** A STUDIO delivery file by name: never handle it as legacy material, with or without its JSON. */
export function isStudioDeliveryName(name: string) {
  return STEM.test(name);
}

/** Files in the folder that belong to the legacy (pre-STUDIO) procedure. */
export function legacyFiles(files: DriveFacts[]) {
  return files.filter(file => !isStudioDeliveryName(file.name));
}

type Manifest = {
  schemaVersion?: unknown; status?: unknown; candidateId?: unknown; versionId?: unknown; videoSha256?: unknown;
  files?: { video?: unknown; manifest?: unknown; text?: unknown };
  video?: { driveFileId?: unknown };
  approval?: { state?: unknown };
  delivery?: { kind?: unknown; folderId?: unknown; deliveredAt?: unknown; videoSha256?: unknown;
    text?: { driveFileId?: unknown; filename?: unknown; sha256?: unknown } };
};

/**
 * One JSON in the posting folder against the folder listing and the hashes of the bytes A04 read.
 * hashes: SHA-256 (hex) of the MP4 and TXT bytes downloaded by A04, keyed by Drive file ID.
 */
export function checkDeliverySet(input: {
  folderId: string; manifestFile: DriveFacts; manifest: unknown; folder: DriveFacts[]; hashes: Record<string, string | undefined>;
}): SetVerdict {
  const { folderId, manifestFile, folder, hashes } = input;
  const m = (input.manifest ?? {}) as Manifest;
  const reasons: string[] = [];
  const fail = (status: "incomplete" | "unverifiable" | "mismatch" | "not_approved") => ({ postable: false as const, status, reasons });

  if (manifestFile.trashed || manifestFile.parentId !== folderId) { reasons.push("JSONが納品フォルダの直下にない"); return fail("mismatch"); }
  if (m.schemaVersion !== 2 || m.status !== "approved_for_posting" || m.approval?.state !== "approved" ||
      m.delivery?.kind !== "posting") {
    reasons.push("公開承認・納品の記録がない"); return fail("not_approved");
  }
  if (m.delivery.folderId !== folderId) { reasons.push("JSONの納品先が、このフォルダではない"); return fail("mismatch"); }

  const candidateId = m.candidateId, versionId = m.versionId, videoSha256 = m.videoSha256;
  const textSha256 = m.delivery.text?.sha256, deliveredAt = m.delivery.deliveredAt;
  const videoId = m.video?.driveFileId, textId = m.delivery.text?.driveFileId;
  if (typeof candidateId !== "string" || !HEX64.test(candidateId) || typeof versionId !== "string" || !HEX64.test(versionId) ||
      typeof videoSha256 !== "string" || !HEX64.test(videoSha256) || m.delivery.videoSha256 !== videoSha256 ||
      typeof videoId !== "string" || typeof textId !== "string" || typeof deliveredAt !== "string" ||
      typeof m.files?.video !== "string" || typeof m.files?.text !== "string" || typeof m.files?.manifest !== "string") {
    reasons.push("照合に必要な項目がJSONにない"); return fail("unverifiable");
  }
  if (typeof textSha256 !== "string" || !HEX64.test(textSha256)) {
    reasons.push("TXTのSHA-256がJSONにない（R4以前の形式）"); return fail("unverifiable");
  }

  const stem = `${candidateId.slice(0, 12)}-${versionId.slice(0, 12)}-`;
  const byId = new Map(folder.map(file => [file.id, file]));
  const video = byId.get(videoId), text = byId.get(textId);
  if (manifestFile.name !== m.files.manifest || !manifestFile.name.startsWith(stem) || !manifestFile.name.endsWith(".json")) {
    reasons.push("JSONの名前が記録と一致しない");
  }
  if (!video || video.trashed || video.parentId !== folderId) reasons.push("動画が納品フォルダにない（保存途中またはID不一致）");
  if (!text || text.trashed || text.parentId !== folderId) reasons.push("TXTが納品フォルダにない（保存途中またはID不一致）");
  if (reasons.length) return fail(video && text ? "mismatch" : "incomplete");

  if (video!.name !== m.files.video || !video!.name.startsWith(stem) || !video!.name.endsWith(".mp4") || video!.mimeType !== "video/mp4") {
    reasons.push("動画の名前・形式が記録と一致しない");
  }
  if (text!.name !== m.files.text || !text!.name.startsWith(stem) || !text!.name.endsWith(".txt")) reasons.push("TXTの名前が記録と一致しない");
  const actualVideo = hashes[videoId], actualText = hashes[textId];
  if (!actualVideo || !actualText) { reasons.push("実ファイルのSHA-256を計算できていない"); return fail("unverifiable"); }
  if (actualVideo !== videoSha256) reasons.push("動画の実SHA-256が記録と一致しない");
  if (actualText !== textSha256) reasons.push("TXTの実SHA-256が記録と一致しない（改変の可能性）");
  if (reasons.length) return fail("mismatch");
  return { postable: true, candidateId, versionId, videoSha256, textSha256, deliveredAt, videoId, textId, manifestId: manifestFile.id };
}

/**
 * Of the postable sets, one per cut and per video: the earliest delivery wins. The others are held and
 * reported. A04 still checks each medium's posting history against candidateId and videoSha256.
 */
export function chooseOnePerCut(sets: Extract<SetVerdict, { postable: true }>[]) {
  const sorted = [...sets].sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt) || a.manifestId.localeCompare(b.manifestId));
  const cuts = new Set<string>(), videos = new Set<string>();
  const chosen: typeof sets = [], held: typeof sets = [];
  for (const set of sorted) {
    if (cuts.has(set.candidateId) || videos.has(set.videoSha256)) { held.push(set); continue; }
    cuts.add(set.candidateId); videos.add(set.videoSha256); chosen.push(set);
  }
  return { chosen, held };
}

/**
 * The whole posting folder. manifests: parsed JSON content by file ID (undefined when it did not parse).
 * STUDIO-named files that no JSON claims are "in progress": not posted, and never legacy.
 */
export function reviewFolder(input: {
  folderId: string; folder: DriveFacts[]; manifests: Record<string, unknown>; hashes: Record<string, string | undefined>;
}) {
  const { folderId, folder, manifests, hashes } = input;
  const live = folder.filter(file => !file.trashed && file.parentId === folderId);
  const postable: Extract<SetVerdict, { postable: true }>[] = [];
  const rejected: { manifestId: string; name: string; status: string; reasons: string[] }[] = [];
  const claimed = new Set<string>();
  for (const file of live.filter(f => isStudioDeliveryName(f.name) && f.name.endsWith(".json"))) {
    claimed.add(file.id);
    const verdict = checkDeliverySet({ folderId, manifestFile: file, manifest: manifests[file.id], folder: live, hashes });
    if (verdict.postable) {
      postable.push(verdict); claimed.add(verdict.videoId); claimed.add(verdict.textId);
    } else {
      rejected.push({ manifestId: file.id, name: file.name, status: verdict.status, reasons: verdict.reasons });
      const m = manifests[file.id] as { video?: { driveFileId?: unknown }; delivery?: { text?: { driveFileId?: unknown } } } | undefined;
      for (const id of [m?.video?.driveFileId, m?.delivery?.text?.driveFileId]) if (typeof id === "string") claimed.add(id);
    }
  }
  const { chosen, held } = chooseOnePerCut(postable);
  return {
    chosen, held, rejected,
    inProgress: live.filter(file => isStudioDeliveryName(file.name) && !claimed.has(file.id)),
    legacy: legacyFiles(live),
  };
}
