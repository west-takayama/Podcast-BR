// Drive に置かれたものを読み取る。素材には一切書き込まない。
//
// 入口は3つ。どれも既存の運用をそのまま使う。
//   1. 04_ショート動画の3点セット(A05-SHORT-R5)   納品 = 公開承認(A00-DEC-20261213-02)
//   2. 投稿指示JSON(*.post.json)と素材
//   3. B03 の「漫画投稿キュー」シート              CEO承認の証跡つき。予約済・公開済は二重投稿の防止に使う
import { parsePost, type Copy, type Network } from "../../src/modules/publisher/engineContract";
import { isStudioDeliveryName, reviewFolder, type DriveFacts } from "../../src/lib/deliveryCheck";
import type { ShortManifest } from "../../src/lib/shortDelivery";
import { composeCopy } from "./checks";
import { fromJst } from "./schedule";
import type { Config, DriveFile, Item, Media, Past, Ports } from "./types";

export type Intake = { items: Item[]; past: Past[]; rejected: { name: string; reason: string }[] };
const mediaOf = (file: DriveFile, extra: Partial<Media> = {}): Media => ({
  fileId: file.id, name: file.name, sha256: file.sha256 ?? "", mime: file.mimeType, bytes: file.size ?? 0,
  width: file.width, height: file.height, durationMs: file.durationMs, ...extra,
});
const reasonOf = (error: unknown) => error instanceof Error ? error.message : "読み取れませんでした。";

function shorts(ports: Ports, config: Config, out: Intake) {
  const files = ports.drive.list(config.postingFolder);
  const folder: DriveFacts[] = files;
  const manifests: Record<string, unknown> = {};
  for (const file of files) if (isStudioDeliveryName(file.name) && file.name.endsWith(".json")) {
    try { manifests[file.id] = JSON.parse(ports.drive.text(file.id, file.sha256)); } catch { manifests[file.id] = undefined; }
  }
  // ここでのハッシュは Drive が計算した値。送る直前に実ファイルから計算し直す。
  const result = reviewFolder({ folderId: config.postingFolder, folder, manifests, hashes: Object.fromEntries(files.map(file => [file.id, file.sha256])) });
  const byId = new Map(files.map(file => [file.id, file]));
  for (const set of result.chosen) {
    const manifest = manifests[set.manifestId] as ShortManifest;
    const spec = manifest.videoSpec;
    const media = mediaOf(byId.get(set.videoId)!, spec ? { width: spec.width ?? undefined, height: spec.height ?? undefined, durationMs: spec.durationMs ?? undefined } : {});
    const base: Copy = { title: manifest.title, text: manifest.description, hashtags: manifest.hashtags, visibility: "public" };
    for (const network of config.shortNetworks) {
      out.items.push({ postId: `short-${set.candidateId.slice(0, 40)}`, series: "short", order: Date.parse(set.deliveredAt) || 0, title: manifest.title,
        network, copy: composeCopy(network, base), media, review: {}, grant: { by: "CEO", source: "04_ショート動画への納品(A00-DEC-20261213-02)" } });
    }
  }
  for (const set of result.held) out.rejected.push({ name: byId.get(set.videoId)?.name ?? set.candidateId, reason: "同じ切り抜き・同じ動画が先に納品されています。" });
  for (const entry of result.rejected) out.rejected.push({ name: entry.name, reason: entry.reasons.join(" ") });
  for (const file of result.inProgress) out.rejected.push({ name: file.name, reason: "保存途中です(投稿情報JSONがまだありません)。" });
  for (const file of result.legacy) if (/^video\//.test((file as DriveFile).mimeType)) out.rejected.push({ name: file.name, reason: "旧方式の素材です。STUDIOから「投稿用に納品」してください。" });
}

function posts(ports: Ports, folderId: string, out: Intake) {
  const files = ports.drive.list(folderId);
  for (const file of files.filter(entry => entry.name.endsWith(".post.json"))) {
    try {
      let raw: unknown;
      try { raw = JSON.parse(ports.drive.text(file.id, file.sha256)); } catch { throw new Error("投稿指示JSONを読めません。"); }
      const post = parsePost(raw);
      let media: Media | null = null;
      if (post.media) {
        const named = files.filter(entry => entry.name === post.media!.filename);
        if (!named.length) throw new Error(`素材「${post.media.filename}」が同じフォルダにありません。`);
        const match = named.find(entry => entry.sha256 === post.media!.sha256);
        if (!match || match.mimeType !== post.media.mimeType) throw new Error(`素材「${post.media.filename}」の中身が、指示書のSHA-256・形式と一致しません。`);
        // Drive が寸法を出さないことがあるため、そのときだけ指示書の値を使う。
        media = mediaOf(match, { width: match.width ?? post.media.width, height: match.height ?? post.media.height,
          durationMs: match.durationMs ?? post.media.durationMs, alt: post.media.alt });
      }
      for (const [network, target] of Object.entries(post.targets) as [Network, NonNullable<typeof post.targets[Network]>][]) {
        const base: Copy = { title: target.title ?? post.title, text: target.text ?? post.text, hashtags: target.hashtags ?? post.hashtags, visibility: "public" };
        const at = target.at ? fromJst(target.at) : undefined;
        if (at !== undefined && !Number.isFinite(at)) throw new Error("予定日時を確認してください。");
        out.items.push({ postId: post.postId, series: post.series, order: post.number ?? (Date.parse(file.createdTime) || 0), title: post.title, network,
          copy: target.text === undefined ? composeCopy(network, base) : base, media, at, review: post.review ?? {} });
      }
    } catch (error) { out.rejected.push({ name: file.name, reason: reasonOf(error) }); }
  }
}

const columns = {
  key: "投稿キー", status: "状況", title: "作品", network: "投稿先", at: "予約希望（JST）", text: "投稿文案", file: "非公開の完成PNG", sha: "画像 SHA-256",
  evidence: "CEO公開承認の証跡", approvedSha: "承認時の画像 SHA-256", approvedAt: "承認時の予約日時", approvedText: "承認時の投稿文",
  note: "処理メモ", reservation: "Metricool予約ID", url: "公開URL",
} as const;

function manga(ports: Ports, queue: NonNullable<Config["mangaQueue"]>, out: Intake) {
  const rows = ports.sheet(queue.spreadsheetId, queue.sheet);
  const head = rows.findIndex(row => row.some(cell => cell.text.trim() === columns.key));
  if (head < 0) throw new Error("漫画投稿キューの見出しが見つかりません。");
  const index = Object.fromEntries(Object.entries(columns).map(([name, label]) => [name, rows[head].findIndex(cell => cell.text.trim() === label)])) as Record<keyof typeof columns, number>;
  const missing = Object.entries(index).filter(([, at]) => at < 0).map(([name]) => columns[name as keyof typeof columns]);
  if (missing.length) throw new Error(`漫画投稿キューの列が見つかりません: ${missing.join("、")}`);
  for (const row of rows.slice(head + 1)) {
    const cell = (name: keyof typeof columns) => row[index[name]]?.text.trim() ?? "";
    const ref = cell("key");
    if (!ref) continue;
    try {
      if (!/instagram/i.test(cell("network"))) throw new Error("投稿先がInstagramではありません。");
      const sha256 = cell("sha").toLowerCase();
      const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::00)?(?:\+09:00)?$/.exec(cell("at"));
      const at = iso ? fromJst(iso[1]) : NaN;
      const number = Number(/-(\d{1,4})-IG$/.exec(ref)?.[1]);
      const status = cell("status");
      const unsure = cell("note").includes("要履歴照合");
      // 予約IDや公開URLがあれば、状況の書き換え忘れがあっても「出したもの」として扱う。
      if (/^(予約済|公開済)/.test(status) || cell("reservation") || cell("url") || unsure) {
        if (!Number.isFinite(at)) throw new Error("予約日時を読めません。");
        out.past.push({ source: "漫画投稿キュー", ref, series: "manga", network: "instagram", sha256, at, title: cell("title"), metricool: true,
          state: unsure ? "unknown" : status.startsWith("公開済") || cell("url") ? "published" : "scheduled", ...(cell("url") ? { url: cell("url") } : {}) });
        continue;
      }
      if (/取消|中止|対象外/.test(status)) continue;
      const fileId = /[-\w]{25,}/.exec(row[index.file]?.url ?? "")?.[0];
      const file = fileId ? ports.drive.get(fileId) : null;
      if (!file || file.trashed) throw new Error("完成PNGを開けません。");
      if (file.sha256 !== sha256) throw new Error("完成PNGの中身が、キューのSHA-256と一致しません。");
      const approved = !!cell("evidence") && cell("approvedSha").toLowerCase() === sha256 && cell("approvedText") === cell("text") && cell("approvedAt") === cell("at");
      out.items.push({ postId: ref, series: "manga", order: number || 0, title: cell("title"), network: "instagram", media: mediaOf(file),
        copy: { title: cell("title"), text: cell("text"), hashtags: [], visibility: "public" }, review: {},
        ...(Number.isFinite(at) ? { at } : {}), ...(approved ? { grant: { by: "CEO", source: `漫画投稿キューの承認: ${cell("evidence").slice(0, 120)}` } } : {}) });
    } catch (error) { out.rejected.push({ name: `漫画投稿キュー ${ref}`, reason: reasonOf(error) }); }
  }
}

/** ひとつの入口が読めなくても、ほかの入口は止めない。 */
export function readIntake(ports: Ports, config: Config): Intake & { mangaRead: boolean; complete: boolean } {
  const out: Intake & { mangaRead: boolean; complete: boolean } = { items: [], past: [], rejected: [], mangaRead: !config.mangaQueue, complete: true };
  const attempt = (name: string, read: () => void) => {
    try { read(); } catch (error) { out.rejected.push({ name, reason: reasonOf(error) }); out.complete = false; return false; }
    return true;
  };
  if (config.mangaQueue) out.mangaRead = attempt("漫画投稿キュー", () => manga(ports, config.mangaQueue!, out));
  if (config.postingFolder) attempt("04_ショート動画", () => shorts(ports, config, out));
  for (const folder of config.intakeFolders) attempt("投稿指示フォルダ", () => posts(ports, folder, out));
  return out;
}
