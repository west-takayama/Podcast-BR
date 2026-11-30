import type { VideoProfile } from "../../lib/video/profiles";

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const uuid = /^[a-f0-9-]{36}$/;

export const presets = {
  normal: { mp3: true, title: true, description: true, shorts: 0, feature: false, social: false },
  enhanced: { mp3: true, title: true, description: true, shorts: 1, feature: false, social: true },
  focus: { mp3: true, title: true, description: true, shorts: 3, feature: true, social: true },
};
export const presetNames = { normal: "通常", enhanced: "強化", focus: "重点" };
type Outputs = typeof presets.normal;
type Direction = {
  preset: keyof typeof presets;
  outputs: Outputs;
  ranges: { startMs: number; endMs: number }[];
  theme?: string;
  videoProfile?: VideoProfile;
  bgm?: true;
};

export type Instruction = {
  format: "bridge-connect-v2" | "bridge-connect-v3" | "bridge-connect-v4"; direction?: Direction; sourceDriveId?: string; jobId: string; executorId: string; episodeId: string;
  title: string; description: string; number: string; sourceSha256: string;
  shorts: number; feature: boolean; captions: boolean; productionApproved: true;
};

export function parseInstruction(raw: unknown): Instruction {
  if (raw && typeof raw === "object" && "format" in raw && raw.format === "bridge-connect-v4") {
    const source = raw as Record<string, unknown>;
    const invalid = () => { throw new Error("制作プリセット、成果物の指定またはショート区間を確認してください。"); };
    const preset = source.preset === undefined ? "normal" : source.preset;
    if (preset !== "normal" && preset !== "enhanced" && preset !== "focus") return invalid();
    const outputs: Outputs = { ...presets[preset] };
    if (source.outputs !== undefined) {
      if (!source.outputs || typeof source.outputs !== "object" || Array.isArray(source.outputs)) return invalid();
      const chosen = source.outputs as Record<string, unknown>;
      const flags = ["mp3", "title", "description", "feature", "social"] as const;
      if (Object.keys(chosen).some(key => key !== "shorts" && !flags.some(flag => flag === key))) return invalid();
      for (const flag of flags) {
        if (chosen[flag] !== undefined && typeof chosen[flag] !== "boolean") return invalid();
        outputs[flag] = chosen[flag] === true;
      }
      const shorts = chosen.shorts === undefined ? 0 : chosen.shorts;
      if (typeof shorts !== "number" || !Number.isInteger(shorts) || shorts < 0 || shorts > 3) return invalid();
      outputs.shorts = shorts;
    }
    if (!Object.values(outputs).some(Boolean)) return invalid();
    const videoProfile = source.videoProfile;
    if (videoProfile !== undefined && videoProfile !== "retro" && videoProfile !== "sns" && videoProfile !== "high") return invalid();
    const bgm = source.bgm;
    if (bgm !== undefined && (typeof bgm !== "boolean" || (bgm && !outputs.mp3 && !outputs.feature))) return invalid();
    const theme = source.shortTheme;
    if (theme !== undefined && (typeof theme !== "string" || !theme.trim() || theme.length > 300 || !outputs.shorts)) return invalid();
    const ranges = source.shortRanges === undefined ? [] : source.shortRanges;
    if (!Array.isArray(ranges) || ranges.length > outputs.shorts || ranges.some(range =>
      !range || !Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs) || range.startMs < 0 ||
      range.endMs - range.startMs < 3000 || range.endMs - range.startMs > 60_000)) return invalid();
    const canonical = ranges.map(({ startMs, endMs }) => ({ startMs, endMs })).sort((a, b) => a.startMs - b.startMs);
    if (canonical.some((range, i) => i > 0 && canonical[i - 1].endMs > range.startMs)) return invalid();
    // Reuse the Drive, identity and approval validation without altering legacy journal records.
    const base = parseInstruction({ ...source, format: "bridge-connect-v3", shorts: outputs.shorts,
      feature: outputs.feature || !outputs.shorts, captions: Boolean(outputs.shorts) });
    return { ...base, format: "bridge-connect-v4", feature: outputs.feature,
      direction: { preset, outputs, ranges: canonical, ...(videoProfile ? { videoProfile } : {}), ...(bgm === true ? { bgm: true as const } : {}), ...(typeof theme === "string" ? { theme: theme.trim() } : {}) } };
  }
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
