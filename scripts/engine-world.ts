// 投稿エンジンの試験環境。**配布する Code.gs そのもの**を、Apps Script の代わりになる
// 囲いの中で動かす。Drive・YouTube・Instagram・Threads は、こちらで作った偽物が応答する。
// 外部への通信は1回も起きない。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import type { CommandBody, EngineStatus } from "../src/modules/publisher/engineContract";
import type { Ledger } from "../engine/core/types";
import { deliveryDetails, postingDetails, shortPostText, type ShortManifest } from "../src/lib/shortDelivery";

export const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
export const OWNER = "owner@example.test";
type File = { id: string; name: string; mimeType: string; parents: string[]; trashed: boolean; createdTime: string; data: Buffer; rev: number; public: boolean; owner: string;
  width?: number; height?: number; durationMs?: number };
export type Post = { network: string; sha: string; text: string; at: number; id: string };
/** before: 届く前に切れる。after: 処理された後に応答だけ失われる。kill: そこで実行が打ち切られる。数値はその状態番号を返す。 */
export type Fault = "before" | "after" | "kill-before" | "kill-after" | number;
const signed = (data: Uint8Array) => Array.from(data, byte => byte > 127 ? byte - 256 : byte);
const bytesOf = (value: unknown) => typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(Array.from(value as number[], byte => byte & 255));
const params = (text: string) => Object.fromEntries(new URLSearchParams(text));

export class World {
  now: number;
  files = new Map<string, File>();
  props = new Map<string, string>();
  sheet: { text: string; url?: string }[][] = [];
  mails: string[] = [];
  /** 実際に世に出たもの。二重投稿はここで数える。 */
  posts: Post[] = [];
  requests: { method: string; url: string }[] = [];
  triggers: string[] = [];
  locked = false;
  fault: (method: string, url: string) => Fault | undefined = () => undefined;
  youtube = { sessions: new Map<string, { body: any; done?: string }>(), videos: new Map<string, any>() };
  containers = new Map<string, { network: string; fields: Record<string, string>; sha: string; at: number; published?: string; error?: boolean }>();
  private serial = 0;
  private killed = false;
  private engine: Record<string, () => string>;

  constructor(now = "2026-12-28T00:00:00+09:00", code = readFileSync("dist-engine/Code.gs", "utf8")) {
    this.now = Date.parse(now);
    const world = this;
    class FakeDate extends Date {
      constructor(...args: any[]) { if (args.length) super(...(args as [number])); else super(world.now); }
      static now() { return world.now; }
    }
    const digest = (_: unknown, value: unknown) => signed(createHash("sha256").update(bytesOf(value)).digest());
    const context = vm.createContext({
      console: { log() {}, info() {}, warn() {} }, Date: FakeDate,
      UrlFetchApp: { fetch: (url: string, options: any) => world.fetch(url, options) },
      ScriptApp: { getOAuthToken: () => "ya29.fixture-token", getProjectTriggers: () => world.triggers.map(name => ({ getHandlerFunction: () => name })),
        deleteTrigger: (trigger: any) => { world.triggers = world.triggers.filter(name => name !== trigger.getHandlerFunction()); },
        newTrigger: (name: string) => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => { world.triggers.push(name); } }) }) }) },
      PropertiesService: { getScriptProperties: () => ({ getProperty: (key: string) => { world.alive(); return world.props.get(key) ?? null; }, setProperty: (key: string, value: string) => { world.alive(); world.props.set(key, String(value)); } }) },
      LockService: { getScriptLock: () => ({ tryLock: () => world.locked ? false : (world.locked = true), releaseLock: () => { world.locked = false; } }) },
      Utilities: { getUuid: () => `${sha(String(++world.serial)).slice(0, 8)}-fixture`, computeDigest: digest, DigestAlgorithm: { SHA_256: 1 }, Charset: { UTF_8: 1 },
        newBlob: (data: number[]) => ({ getAs: () => ({ getBytes: () => signed(Buffer.concat([Buffer.from("JPEG:"), bytesOf(data)])) }) }) },
      SpreadsheetApp: { openById: () => ({ getSheetByName: (name: string) => name === "漫画投稿キュー" && world.sheet.length ? { getDataRange: () => ({
        getDisplayValues: () => world.sheet.map(row => row.map(cell => cell.text)), getFormulas: () => world.sheet.map(row => row.map(() => "")),
        getRichTextValues: () => world.sheet.map(row => row.map(cell => ({ getLinkUrl: () => cell.url ?? null }))) }) } : null }) },
      Session: { getEffectiveUser: () => ({ getEmail: () => OWNER }) },
      MailApp: { sendEmail: (_: string, subject: string, body: string) => { world.alive(); world.mails.push(subject + "\n" + body); } },
    });
    vm.runInContext(code, context);
    this.engine = context as unknown as Record<string, () => string>;
    this.run("setup");
  }
  private alive() { if (this.killed) throw new Error("Exceeded maximum execution time"); }

  run(name: string) { this.killed = false; try { return this.engine[name](); } finally { this.killed = false; this.locked = false; } }
  /** 1回動かして時計を進める。打ち切られたときは null。 */
  tick(minutes = 10) {
    let result: string | null = null;
    try { result = this.run("tick"); } catch (error) { this.lastError = String((error as Error).message); }
    this.now += minutes * 60_000;
    return result;
  }
  lastError = "";
  until(time: string, step = 10) { const end = Date.parse(time); while (this.now <= end) this.tick(step); }
  id(key: string) { return this.props.get(key)!; }
  get status(): EngineStatus { return JSON.parse(this.files.get(this.id("STATUS"))!.data.toString()); }
  get ledger(): Ledger { return JSON.parse(this.files.get(this.id(this.props.get("LIVE") ? "LEDGER_LIVE" : "LEDGER_SIM"))!.data.toString()); }
  job(postId: string, network: string) { return this.status.jobs.find(job => job.postId === postId && job.network === network); }

  put(folder: string, name: string, mimeType: string, data: string | Buffer, extra: Partial<File> = {}) {
    const id = extra.id ?? `file-${String(++this.serial).padStart(24, "0")}`;
    this.files.set(id, { id, name, mimeType, parents: [folder], trashed: false, createdTime: new Date(this.now).toISOString(), data: Buffer.from(data as Buffer), rev: 1, public: false, owner: OWNER, ...extra });
    return id;
  }
  command(body: CommandBody, extra: Record<string, unknown> = {}, file: Partial<File> = {}) {
    const id = `cmd-${++this.serial}`;
    return this.put(this.id("COMMANDS"), `command-${id}.json`, "application/json", JSON.stringify({ schema: "bridge-radio.engine.command.v1", id, issuedAt: new Date(this.now).toISOString(),
      env: this.props.get("LIVE") ? "live" : "sim", ...body, ...extra }), file);
  }
  /** 投稿指示JSONと素材を「受付」へ置く。 */
  post(postId: string, options: { series?: string; number?: number; title?: string; text?: string; hashtags?: string[]; mime?: string; width?: number; height?: number; durationMs?: number;
    data?: string; targets?: Record<string, unknown>; review?: Record<string, unknown> | null; folder?: string } = {}) {
    const mime = options.mime ?? "image/png", folder = options.folder ?? this.id("INTAKE"), name = `${postId}.${mime === "video/mp4" ? "mp4" : mime === "image/jpeg" ? "jpg" : "png"}`;
    const data = Buffer.from(options.data ?? `素材 ${postId}`), media = mime === "none" ? null : { filename: name, sha256: sha(data), mimeType: mime };
    if (media) this.put(folder, name, mime, data, { width: options.width ?? 1080, height: options.height ?? 1350, ...(mime === "video/mp4" ? { durationMs: options.durationMs ?? 30_000 } : {}) });
    return this.put(folder, `${postId}.post.json`, "application/json", JSON.stringify({ schema: "bridge-radio.post.v1", postId, series: options.series ?? "manga", number: options.number,
      title: options.title ?? `題名 ${postId}`, text: options.text ?? "合成の投稿文です。", hashtags: options.hashtags ?? ["#合成"], media, targets: options.targets ?? { instagram: {} },
      ...(options.review === null ? {} : { review: options.review ?? { rights: "confirmed", ai: "none", madeForKids: false } }) }));
  }
  /** STUDIO が実際に作るのと同じ3点セットを 04 へ置く。 */
  delivery(seed: string, folder: string, options: { data?: string } = {}) {
    const candidateId = sha(`candidate ${seed}`), versionId = sha(`version ${seed}`), stem = `${candidateId.slice(0, 12)}-${versionId.slice(0, 12)}-${seed}`;
    const video = Buffer.from(options.data ?? `動画 ${seed}`), files = { video: `${stem}.mp4`, manifest: `${stem}.json`, text: `${stem}.txt` };
    const videoId = this.put(folder, files.video, "video/mp4", video), textId = `file-text-${++this.serial}`;
    const manifest = postingDetails({ schemaVersion: 2, status: "pending_owner_approval", candidateId, versionId, title: `合成ショート ${seed}`, description: "合成の説明文です。", hashtags: ["#合成"],
      video: { driveFileId: videoId, filename: files.video, mimeType: "video/mp4" }, range: { startMs: 0, endMs: 30_000 }, videoSha256: sha(video),
      ...deliveryDetails({ files, range: { startMs: 0, endMs: 30_000 }, captions: true, videoSpec: { container: "video/mp4", durationMs: 30_000, width: 720, height: 1280, frameRate: 30,
        videoCodec: "avc", audioCodec: "aac", audioSampleRate: 48_000, audioChannels: 1 } }) } as ShortManifest,
    { kind: "posting", folderId: folder, folderName: "04_ショート動画", deliveredAt: new Date(this.now).toISOString(), decision: "A00-DEC-20261213-03", videoSha256: sha(video), text: { driveFileId: textId, filename: files.text } });
    const text = shortPostText(manifest);
    manifest.delivery!.text.sha256 = sha(text);
    this.put(folder, files.text, "text/plain", text, { id: textId });
    this.put(folder, files.manifest, "application/json", JSON.stringify(manifest));
    return { postId: `short-${candidateId.slice(0, 40)}`, videoId, sha: sha(video) };
  }
  /** A04 の代わりに、依頼書を読んで予約し、結果を返す。 */
  relay(answer: (request: any) => Record<string, unknown> | null) {
    let handled = 0;
    for (const file of [...this.files.values()].filter(entry => entry.parents[0] === this.id("REQUESTS") && entry.name.startsWith("request-") && !entry.trashed)) {
      const request = JSON.parse(file.data.toString()), provider = answer(request);
      if (!provider) continue;
      handled++;
      this.put(this.id("RECEIPTS"), `receipt-${request.requestId}-${++this.serial}.json`, "application/json", JSON.stringify({ schema: "bridge-radio.engine.receipt.v1", requestId: request.requestId,
        idempotencyKey: request.idempotencyKey, network: request.destination.network, sha256: request.media?.sha256 ?? null, observedAt: new Date(this.now).toISOString(), provider }));
    }
    return handled;
  }

  /** STUDIO(ブラウザ)からの Drive 通信。drive.file で行う読み書きだけに応える。 */
  browser(method: string, address: string, headers: Record<string, string>, body: Buffer): { status: number; headers?: Record<string, string>; body?: string | Buffer } {
    const url = new URL(address), json = (value: unknown) => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
    if (url.pathname.endsWith("/files/generateIds")) return json({ ids: Array.from({ length: Number(url.searchParams.get("count")) }, () => `file-${String(++this.serial).padStart(24, "0")}`) });
    if (url.searchParams.get("uploadType") === "multipart") {
      const parts = body.toString().split(/\r\n\r\n/), meta = JSON.parse(parts[1].split("\r\n--")[0]);
      return json({ id: this.put(meta.parents[0], meta.name, meta.mimeType, parts[2].split("\r\n--")[0]) });
    }
    if (url.searchParams.get("uploadType") === "resumable" && method === "POST") {
      const meta = JSON.parse(body.toString());
      this.uploads.set(meta.id, meta);
      return { status: 200, headers: { location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${meta.id}` } };
    }
    if (method === "PUT") {
      const meta = this.uploads.get(url.searchParams.get("upload_id")!);
      this.put(meta.parents[0], meta.name, meta.mimeType, body, { id: meta.id, width: this.uploadSize[0], height: this.uploadSize[1] });
      return json({ id: meta.id });
    }
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    if (url.searchParams.get("alt") === "media") return this.files.has(id) ? { status: 200, body: this.files.get(id)!.data } : { status: 404 };
    return json({ id, mimeType: "application/vnd.google-apps.folder", capabilities: { canAddChildren: true } });
  }
  uploads = new Map<string, any>();
  /** Drive が画像から読み取る寸法の代わり。 */
  uploadSize = [0, 0];

  private fetch(url: string, options: any) {
    this.alive();
    const method = String(options.method).toUpperCase(), fault = this.fault(method, url);
    this.requests.push({ method, url });
    const lose = () => { throw new Error("Address unavailable"); };
    if (fault === "kill-before") { this.killed = true; this.alive(); }
    if (fault === "before") lose();
    if (typeof fault === "number") return this.reply(fault, { error: { message: `fixture ${fault}` } });
    const response = this.route(method, new URL(url), options);
    if (fault === "kill-after") { this.killed = true; this.alive(); }
    if (fault === "after") lose();
    return response;
  }
  private reply(status: number, body: unknown = {}, headers: Record<string, string> = {}, raw?: Buffer) {
    const data = raw ?? Buffer.from(JSON.stringify(body));
    return { getResponseCode: () => status, getAllHeaders: () => headers, getContentText: () => data.toString("utf8"), getContent: () => signed(data) };
  }
  private route(method: string, url: URL, options: any) {
    const auth = options.headers?.Authorization, payload = options.payload;
    if (url.hostname === "www.googleapis.com" && url.pathname.includes("/drive/v3/files")) {
      if (auth !== "Bearer ya29.fixture-token") return this.reply(401);
      return this.drive(method, url, payload);
    }
    if (url.hostname === "www.googleapis.com" && url.pathname.includes("/youtube/v3")) return auth === "Bearer ya29.fixture-token" ? this.tube(method, url, options) : this.reply(401);
    if (url.hostname === "graph.instagram.com" || url.hostname === "graph.threads.net") return this.graph(method, url, options);
    throw new Error(`想定外の通信先: ${url.hostname}`);
  }
  private drive(method: string, url: URL, payload: any) {
    const [, id, action] = /files(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(url.pathname)!;
    const view = (file: File) => ({ id: file.id, name: file.name, mimeType: file.mimeType, parents: file.parents, trashed: file.trashed, createdTime: file.createdTime, size: String(file.data.length),
      sha256Checksum: sha(file.data), headRevisionId: `r${file.rev}`, owners: [{ emailAddress: file.owner }],
      ...(file.mimeType.startsWith("image/") ? { imageMediaMetadata: { width: file.width, height: file.height } } : {}),
      ...(file.mimeType.startsWith("video/") && file.durationMs ? { videoMediaMetadata: { width: file.width, height: file.height, durationMillis: String(file.durationMs) } } : {}) });
    if (!id) {
      if (method === "GET") {
        const parent = /'([^']+)' in parents/.exec(url.searchParams.get("q")!)![1];
        return this.reply(200, { files: [...this.files.values()].filter(file => file.parents[0] === parent && !file.trashed).map(view) });
      }
      const meta = JSON.parse(payload);
      return this.reply(200, { id: this.put(meta.parents?.[0] ?? "root", meta.name, meta.mimeType, "") });
    }
    const file = this.files.get(decodeURIComponent(id));
    if (!file) return this.reply(404);
    if (action === "permissions") { file.public = true; return this.reply(200, { id: "anyone" }); }
    if (method === "DELETE") { this.files.delete(file.id); return this.reply(204); }
    if (method === "PATCH") {
      if (url.pathname.startsWith("/upload/")) { file.data = bytesOf(payload); file.rev++; } else Object.assign(file, JSON.parse(payload));
      return this.reply(200, view(file));
    }
    return url.searchParams.get("alt") === "media" ? this.reply(200, null, {}, file.data) : this.reply(200, view(file));
  }
  private tube(method: string, url: URL, options: any) {
    const video = (id: string) => {
      const entry = this.youtube.videos.get(id);
      if (entry?.status.publishAt && this.now >= Date.parse(entry.status.publishAt) && entry.status.privacyStatus === "private") {
        entry.status = { ...entry.status, privacyStatus: "public" }; delete entry.status.publishAt; this.release("youtube", entry.sha, entry.snippet.description, id, entry.dueAt);
      }
      return entry;
    };
    if (url.pathname.startsWith("/upload/")) {
      const key = url.searchParams.get("upload_id");
      if (!key) { const id = `up-${++this.serial}`; this.youtube.sessions.set(id, { body: JSON.parse(options.payload) }); return this.reply(200, {}, { Location: `https://www.googleapis.com/upload/youtube/v3/videos?upload_id=${id}` }); }
      const session = this.youtube.sessions.get(key);
      if (!session) return this.reply(404);
      if (options.headers?.["Content-Range"]) return session.done ? this.reply(200, video(session.done)) : this.reply(308);
      const id = `yt_${++this.serial}`, data = bytesOf(options.payload);
      session.done = id;
      this.youtube.videos.set(id, { id, sha: sha(data), snippet: session.body.snippet, status: { ...session.body.status, uploadStatus: "uploaded" }, dueAt: Date.parse(session.body.status.publishAt ?? "") });
      if (session.body.status.privacyStatus === "public") this.release("youtube", sha(data), session.body.snippet.description, id);
      return this.reply(200, video(id));
    }
    if (url.pathname.endsWith("/videos") && method === "GET") { const entry = video(url.searchParams.get("id")!); return this.reply(200, { items: entry ? [{ ...entry, statistics: { viewCount: "120", likeCount: "7", commentCount: "1" } }] : [] }); }
    if (url.pathname.endsWith("/videos") && method === "PUT") { const body = JSON.parse(options.payload), entry = video(body.id); entry.status = { ...body.status, uploadStatus: "uploaded" }; return this.reply(200, entry); }
    if (url.pathname.endsWith("/channels")) return this.reply(200, { items: [{ contentDetails: { relatedPlaylists: { uploads: "UU" } } }] });
    return this.reply(200, { items: [] });
  }
  private graph(method: string, url: URL, options: any) {
    const network = url.hostname === "graph.instagram.com" ? "instagram" : "threads";
    if (url.pathname.endsWith("refresh_access_token")) return this.reply(200, { access_token: `${url.searchParams.get("access_token")}+` });
    if (!/^Bearer (ig|th)-token/.test(options.headers?.Authorization ?? "")) return this.reply(401, { error: { message: "bad token access_token=secret123" } });
    const last = url.pathname.split("/").pop()!, body = params(options.payload ?? "");
    if (method === "POST" && (last === "media" || last === "threads")) {
      let digest = "";
      const link = body.image_url ?? body.video_url;
      if (link) {
        const file = this.files.get(new URL(link).searchParams.get("id")!);
        // 公開されていない素材は、媒体から見えない。
        if (!file?.public) return this.reply(400, { error: { message: "Media download has failed" } });
        if (network === "instagram" && body.image_url && file.mimeType !== "image/jpeg") return this.reply(400, { error: { message: "Only JPEG" } });
        digest = sha(file.data.subarray(0, 5).toString() === "JPEG:" ? file.data.subarray(5) : file.data);
      }
      const id = `9${String(++this.serial).padStart(6, "0")}`;
      this.containers.set(id, { network, fields: body, sha: digest || `text:${sha(body.text)}`, at: this.now });
      return this.reply(200, { id });
    }
    if (method === "POST") {
      const container = this.containers.get(body.creation_id);
      if (!container || container.published || this.now - container.at > 86_400_000) return this.reply(400, { error: { message: "container unavailable" } });
      container.published = `8${String(++this.serial).padStart(6, "0")}`;
      this.release(network, container.sha, container.fields.caption ?? container.fields.text, container.published);
      return this.reply(200, { id: container.published });
    }
    if (last === "insights") return this.reply(200, { data: [{ name: "views", values: [{ value: 55 }] }, { name: "likes", values: [{ value: 4 }] }] });
    if (last === "media" || last === "threads") return this.reply(200, { data: this.posts.filter(post => post.network === network).map(post => ({ id: post.id, caption: post.text, text: post.text })) });
    const container = this.containers.get(last);
    if (!container) return this.reply(200, { permalink: `https://www.${network}.com/p/${last}/` });
    const state = container.published ? "PUBLISHED" : container.error ? "ERROR" : this.now - container.at > 86_400_000 ? "EXPIRED" : this.now - container.at < 60_000 ? "IN_PROGRESS" : "FINISHED";
    return this.reply(200, { status_code: state, status: state });
  }
  private release(network: string, digest: string, text: string, id: string, at = this.now) { this.posts.push({ network, sha: digest, text, at, id }); }
  /** 予約時刻を過ぎた YouTube 動画を公開済みにする(エンジンが止まっていても媒体側で公開される)。 */
  settleYouTube() { for (const id of this.youtube.videos.keys()) this.route("GET", new URL(`https://www.googleapis.com/youtube/v3/videos?id=${id}`), { headers: { Authorization: "Bearer ya29.fixture-token" } }); }
}
