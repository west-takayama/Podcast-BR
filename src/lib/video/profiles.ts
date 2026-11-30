/** Export parameters shared by the interactive and CONNECT workflows. */
export const retroVideo = {
  short: { width: 360, height: 640, fps: 15, bitrate: 450_000 },
  feature: { width: 640, height: 360, fps: 15, bitrate: 180_000 },
} as const;

export const snsVideo = { shortResolution: 720, featureHeight: 720 } as const;
export type ShortResolution = 360 | 720 | 1080;
export type VideoProfile = "retro" | "sns";

export const videoProfileNames: Record<VideoProfile, string> = {
  retro: "RETRO STANDARD",
  sns: "SNS向け高画質",
};

export const shortHeight = (resolution: ShortResolution) =>
  resolution === 360 ? retroVideo.short.height : resolution === 720 ? 1280 : 1920;
