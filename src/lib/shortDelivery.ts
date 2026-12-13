// A05-SHORT-R1: delivery details added to the schemaVersion 2 manifest, and the
// human-readable post TXT derived from that manifest. Both are local only: no
// Gemini or other network call is made here. Unknown facts stay null and are
// printed as 未確認 instead of being guessed.

export const APPROVAL_DECISION = "A00-DEC-20261213-02";
/** Decision adding the explicit posting delivery, TXT for CONNECT and the 第N回 notation. */
export const DELIVERY_DECISION = "A00-DEC-20261213-03";
export const POSTING_FOLDER_NAME = "04_ショート動画";
const UNKNOWN = "未確認";
const codecName: Record<string, string> = { avc: "H.264", hevc: "H.265", vp8: "VP8", vp9: "VP9", av1: "AV1", aac: "AAC", opus: "Opus", mp3: "MP3" };

export type VideoSpec = {
  /** Container read from the file's own bytes, e.g. "video/mp4". Optional on R1 manifests. */
  container?: string | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  audioSampleRate: number | null;
  audioChannels: number | null;
};

export type DeliveryRecord = {
  kind: "posting";
  folderId: string;
  folderName: string;
  deliveredAt: string;
  decision: string;
  videoSha256: string;
  /** sha256: SHA-256 (hex) of the TXT bytes as stored in Drive (A05-SHORT-R5). Absent in R2–R4 deliveries. */
  text: { driveFileId: string; filename: string; sha256?: string };
};

export type ShortManifest = {
  schemaVersion: 2;
  /** Candidates stay pending. Only a posting delivery (A05-SHORT-R2) is approved_for_posting. */
  status: "pending_owner_approval" | "approved_for_posting";
  candidateId: string;
  versionId: string;
  title: string;
  description: string;
  hashtags: string[];
  parent?: { episodeId: string; title: string; number: string };
  video: { driveFileId: string; filename: string; mimeType: string };
  range: { startMs: number; endMs: number };
  // Added in A05-SHORT-R1. Readers of the original schemaVersion 2 ignore them.
  files?: { video: string; manifest: string; text: string };
  source?: { episodeNumber: string | null; episodeTitle: string | null; rssGuid: string | null; start: string; end: string };
  videoSpec?: VideoSpec | null;
  aiUsage?: { studioGeneratedMedia: "none"; captionsBurnedIn: boolean | null; postTextOrigin: null };
  rights?: { musicAddedByStudio: "none"; sourceMaterialRights: null; thirdPartyRights: null };
  audience?: null;
  approval?: { state: "pending_owner_approval" | "approved"; decision: string; deliveredBy: string; requiredChecks: string[] };
  /** SHA-256 of the finished video bytes. A text-only revision keeps this value. */
  videoSha256?: string;
  /** Present only in the posting folder. Rights review is separate from approval and stays unconfirmed. */
  delivery?: DeliveryRecord;
  rightsReview?: { thirdPartyRights: null; aiDisclosure: null; audience: null };
};

/**
 * Posting needs MP4 with H.264 video and AAC audio at 30 fps, judged from the file
 * itself rather than its name or MIME label. Returns the reasons it does not fit.
 */
export function postingFitness(spec: VideoSpec | null | undefined) {
  if (!spec) return ["動画の形式を読み取れませんでした。"];
  const reasons: string[] = [];
  if (spec.container !== "video/mp4") reasons.push(`コンテナが${spec.container ?? "不明"}です（MP4が必要）。`);
  if (spec.videoCodec !== "avc") reasons.push(`映像が${codecName[spec.videoCodec ?? ""] ?? spec.videoCodec ?? "不明"}です（H.264が必要）。`);
  if (spec.audioCodec !== "aac") reasons.push(`音声が${codecName[spec.audioCodec ?? ""] ?? spec.audioCodec ?? "不明"}です（AACが必要）。`);
  if (spec.frameRate === null || Math.abs(spec.frameRate - 30) > 0.5) reasons.push(`フレームレートが${spec.frameRate ?? "不明"}fpsです（30fpsが必要）。`);
  const size = `${spec.width}x${spec.height}`;
  if (size !== "720x1280" && size !== "1080x1920") reasons.push(`解像度が${spec.width ?? "?"}×${spec.height ?? "?"}です（720×1280または1080×1920が必要）。`);
  return reasons;
}

/** Milliseconds from the start of the original source, as HH:MM:SS.mmm. */
export function sourceTimestamp(ms: number) {
  const value = Math.max(0, Math.round(ms));
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(Math.floor(value / 3_600_000))}:${pad(Math.floor(value / 60_000) % 60)}:${pad(Math.floor(value / 1000) % 60)}.${pad(value % 1000, 3)}`;
}

/** Reads the finished file's own container metadata. Returns null rather than assumed values. */
export async function probeShortVideo(blob: Blob): Promise<VideoSpec | null> {
  try {
    const { Input, BlobSource, ALL_FORMATS } = await import("mediabunny");
    const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    try {
      const format = await input.getFormat();
      const video = await input.getPrimaryVideoTrack();
      const audio = await input.getPrimaryAudioTrack();
      const seconds = await input.computeDuration();
      const stats = video ? await video.computePacketStats(120) : null;
      const rate = stats?.averagePacketRate;
      return {
        container: format.mimeType || null,
        durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null,
        width: video?.displayWidth || null,
        height: video?.displayHeight || null,
        frameRate: rate && Number.isFinite(rate) ? Math.round(rate * 100) / 100 : null,
        videoCodec: video?.codec ?? null,
        audioCodec: audio?.codec ?? null,
        audioSampleRate: audio?.sampleRate || null,
        audioChannels: audio?.numberOfChannels || null,
      };
    } finally {
      input.dispose();
    }
  } catch {
    return null;
  }
}

/** Fields that turn a candidate manifest into the posting manifest. Rights stay unconfirmed. */
export function postingDetails(manifest: ShortManifest, delivery: DeliveryRecord): ShortManifest {
  return {
    ...manifest,
    status: "approved_for_posting",
    approval: {
      state: "approved",
      decision: APPROVAL_DECISION,
      deliveredBy: `指定投稿用Drive「${POSTING_FOLDER_NAME}」（${delivery.folderId}）への納品（${delivery.decision}）。`,
      requiredChecks: manifest.approval?.requiredChecks ?? ["第三者の権利", "媒体別の重複", "AI申告", "視聴者区分"],
    },
    delivery,
    rightsReview: { thirdPartyRights: null, aiDisclosure: null, audience: null },
  };
}

export function deliveryDetails(options: {
  files: { video: string; manifest: string; text: string };
  parent?: { title: string; number: string };
  rssGuid?: string | null;
  range: { startMs: number; endMs: number };
  videoSpec: VideoSpec | null;
  captions?: boolean;
}): Required<Pick<ShortManifest, "files" | "source" | "videoSpec" | "aiUsage" | "rights" | "audience" | "approval">> {
  return {
    files: options.files,
    source: {
      episodeNumber: options.parent?.number ?? null,
      episodeTitle: options.parent?.title ?? null,
      rssGuid: options.rssGuid || null,
      start: sourceTimestamp(options.range.startMs),
      end: sourceTimestamp(options.range.endMs),
    },
    videoSpec: options.videoSpec,
    // Fact from the renderer: STUDIO composes the recording, the chosen image
    // or video, and text. It does not synthesize voice, music or imagery.
    // Whether the post text is an unedited Gemini draft is not recorded.
    aiUsage: { studioGeneratedMedia: "none", captionsBurnedIn: typeof options.captions === "boolean" ? options.captions : null, postTextOrigin: null },
    rights: { musicAddedByStudio: "none", sourceMaterialRights: null, thirdPartyRights: null },
    audience: null,
    approval: {
      state: "pending_owner_approval",
      decision: APPROVAL_DECISION,
      deliveredBy: `指定投稿用Drive「${POSTING_FOLDER_NAME}」への納品をもって公開承認とする。STUDIOからの保存は承認ではない。`,
      requiredChecks: ["第三者の権利", "媒体別の重複", "AI申告", "視聴者区分"],
    },
  };
}

const known = (value: unknown, format: (v: never) => string = v => String(v)) =>
  value === null || value === undefined || value === "" ? UNKNOWN : format(value as never);

function specLine(spec: VideoSpec | null | undefined) {
  if (!spec) return UNKNOWN;
  return [
    known(spec.durationMs, (ms: number) => `${(ms / 1000).toFixed(1)}秒`),
    spec.width && spec.height ? `${spec.width}×${spec.height}` : UNKNOWN,
    known(spec.frameRate, (fps: number) => `${fps}fps`),
    `映像 ${known(spec.videoCodec, (c: string) => codecName[c] ?? c)}`,
    `音声 ${known(spec.audioCodec, (c: string) => codecName[c] ?? c)}` +
      (spec.audioSampleRate ? ` ${spec.audioSampleRate / 1000}kHz` : "") + (spec.audioChannels ? ` ${spec.audioChannels}ch` : ""),
  ].join(" / ");
}

/**
 * UTF-8 text for the person scheduling the post. Everything above the divider
 * is meant to be copied; management facts sit below it so they are not posted.
 */
export function shortPostText(manifest: ShortManifest) {
  const tags = manifest.hashtags.join(" ");
  const caption = [manifest.description, tags].filter(Boolean).join("\n\n");
  const parent = manifest.parent;
  const source = manifest.source;
  const captions = manifest.aiUsage?.captionsBurnedIn;
  const lines = [
    "【タイトル】", manifest.title, "",
    "【本文】", manifest.description || "（なし）", "",
    "【ハッシュタグ】", tags || "（なし）", "",
    "【本文＋ハッシュタグ（そのまま貼り付け用）】", caption || "（なし）", "",
    "==============================",
    "以下は管理情報です。投稿本文に含めないでください。",
    "==============================",
    `動画ファイル: ${manifest.files?.video ?? manifest.video.filename}`,
    `投稿情報JSON: ${known(manifest.files?.manifest)}`,
    `候補ID: ${manifest.candidateId}`,
    `版ID: ${manifest.versionId}`,
    `元番組: ${parent ? `第${parent.number}回「${parent.title}」` : UNKNOWN}`,
    `配信GUID: ${known(source?.rssGuid)}`,
    `元音源の範囲: ${sourceTimestamp(manifest.range.startMs)}〜${sourceTimestamp(manifest.range.endMs)}`,
    `動画仕様: ${specLine(manifest.videoSpec)}`,
    `生成AI: STUDIO内でのAI音声・AI映像・AI楽曲の生成なし。字幕の焼き込み ${captions === true ? "あり" : captions === false ? "なし" : UNKNOWN}。` +
      `投稿文がGemini生成案のままか人が編集したかは${UNKNOWN}。`,
    `使用楽曲・素材: STUDIOで追加した楽曲なし。元音源・背景素材に含まれる楽曲や第三者の権利は${UNKNOWN}。`,
    `視聴者区分: ${UNKNOWN}`,
    manifest.delivery
      ? `公開承認: 承認済み（${manifest.status}）。指定投稿用Drive「${manifest.delivery.folderName}」へ ${manifest.delivery.deliveredAt} に納品（${manifest.approval?.decision ?? APPROVAL_DECISION}、${manifest.delivery.decision}）。`
      : `公開承認: 未承認（${manifest.status}）。指定投稿用Drive「${POSTING_FOLDER_NAME}」への納品をもって公開承認とする（${manifest.approval?.decision ?? APPROVAL_DECISION}）。`,
    `権利確認（公開承認とは別項目）: 第三者の権利・媒体別の重複・AI申告・視聴者区分は${UNKNOWN}。投稿前に確認する。`,
    ...(manifest.videoSha256 ? [`動画SHA-256: ${manifest.videoSha256}`] : []),
    "",
  ];
  return lines.join("\n");
}
