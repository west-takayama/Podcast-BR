/** Export parameters shared by the interactive and CONNECT workflows. */
export const retroVideo = {
  short: { width: 360, height: 640, fps: 15, bitrate: 450_000 },
  feature: { width: 640, height: 360, fps: 15, bitrate: 180_000 },
} as const;

export const snsVideo = {
  short: { width: 720, height: 1280, fps: 30, bitrate: 650_000 },
  feature: { ...retroVideo.feature, fps: 24 },
} as const;
export type ShortResolution = 360 | 720 | 1080 | "sns";
export type VideoProfile = "retro" | "sns" | "high";

export const videoProfileNames: Record<VideoProfile, string> = {
  retro: "RETRO STANDARD（SNS対応）",
  sns: "RETRO STANDARD（SNS対応）",
  high: "高画質",
};

export const shortHeight = (resolution: ShortResolution) =>
  resolution === "sns" ? snsVideo.short.height : resolution === 360 ? retroVideo.short.height : resolution === 720 ? 1280 : 1920;
