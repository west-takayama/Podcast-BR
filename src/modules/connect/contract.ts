const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const uuid = /^[a-f0-9-]{36}$/;

export type Instruction = {
  format: "bridge-connect-v2" | "bridge-connect-v3"; sourceDriveId?: string; jobId: string; executorId: string; episodeId: string;
  title: string; description: string; number: string; sourceSha256: string;
  shorts: number; feature: boolean; captions: boolean; productionApproved: true;
};

export function parseInstruction(raw: unknown): Instruction {
  const value = raw as Instruction | null;
  const text = (str: unknown, max: number) => typeof str === "string" && str.trim() && str.length <= max;
  if (!value || !["bridge-connect-v2", "bridge-connect-v3"].includes(value.format) || value.productionApproved !== true ||
      !text(value.jobId, 80) || !idPattern.test(value.jobId) || !text(value.episodeId, 80) || !idPattern.test(value.episodeId) ||
      !text(value.executorId, 36) || !uuid.test(value.executorId) ||
      (value.sourceDriveId !== undefined && (typeof value.sourceDriveId !== "string" || !/^[A-Za-z0-9_-]{10,128}$/.test(value.sourceDriveId))) ||
      (value.format === "bridge-connect-v3" && (!value.sourceDriveId || (value.shorts > 0 && !value.captions))) ||
      !text(value.sourceSha256, 64) || !/^[a-f0-9]{64}$/.test(value.sourceSha256) ||
      !text(value.title, 300) || !text(value.description, 5000) || !text(value.number, 24) ||
      !Number.isInteger(value.shorts) || value.shorts < 0 || value.shorts > 3 ||
      typeof value.feature !== "boolean" || typeof value.captions !== "boolean" || (!value.feature && !value.shorts)) {
    throw new Error("指示の形式、制作承認または対象の指定を確認してください。");
  }
  const { format, sourceDriveId, jobId, executorId, episodeId, title, description, number, sourceSha256, shorts, feature, captions, productionApproved } = value;
  return { format, ...(sourceDriveId ? { sourceDriveId } : {}), jobId, executorId, episodeId, title, description, number, sourceSha256, shorts, feature, captions, productionApproved };
}
