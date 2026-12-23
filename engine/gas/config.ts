import type { Config, Network } from "../core/types";

/**
 * 既定の運用。フォルダやシートのIDは公開リポジトリに書かず、スクリプトのプロパティから入れる。
 * 時刻は既存 PUBLISHER の参考時刻(Instagram・TikTok 10時、YouTube 16時)に合わせてある。
 */
export const defaults: Config = {
  brandId: "7399385",
  accounts: { instagram: "bridge_radio", tiktok: "bridgeradio2000", youtube: "UCTY_9yQowUpcUEPdh574WaA" },
  postingFolder: "", intakeFolders: [], mangaQueue: null,
  folders: { requests: "", receipts: "", commands: "" },
  shortNetworks: ["instagram", "tiktok", "youtube"],
  slots: {
    manga: { instagram: "07:00", x: "07:00", threads: "07:00" },
    short: { instagram: "10:00", tiktok: "10:00", youtube: "16:00", x: "12:00", threads: "12:00" },
    image: { instagram: "19:00", x: "19:00", threads: "19:00" },
    text: { x: "12:30", threads: "12:30" },
  },
  // Metricool を先に試し、枠が無いときに公式APIへ回す。YouTubeだけは公式APIが無料で
  // 予約もでき、Metricool の枠(月20本)を TikTok に残せるので先にしてある。
  routes: { instagram: ["metricool", "meta"], tiktok: ["metricool"], youtube: ["youtube", "metricool"], x: ["manual"], threads: ["meta", "metricool"] },
  metricoolLimit: 20,
  metricoolReserve: { tiktok: 8 },
  reviewDefaults: {},
  allowPublicCopy: false,
  stockWarnDays: 5,
};
export const liveNetworks = (value: string | null): Network[] =>
  (value ?? "").split(",").map(name => name.trim()).filter((name): name is Network => ["instagram", "tiktok", "youtube", "x", "threads"].includes(name));
