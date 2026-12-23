// Google Apps Script との接続部。判断は core に任せ、ここでは読み書きだけを行う。
import type { EngineStatus, Env } from "../../src/modules/publisher/engineContract";
import { tick as run } from "../core/engine";
import { emptyLedger } from "../core/ledger";
import type { Config, DriveFile, HttpRequest, HttpResponse, Ledger, Media, Ports } from "../core/types";
import { redact } from "../providers/http";
import { defaults, liveNetworks } from "./config";

const DRIVE = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FIELDS = "id,name,mimeType,parents,trashed,createdTime,size,sha256Checksum,imageMediaMetadata(width,height),videoMediaMetadata(width,height,durationMillis),owners(emailAddress)";
const ROOT = "BRIDGE RADIO 投稿エンジン";
const FOLDERS = { INTAKE: "受付", COMMANDS: "操作", REQUESTS: "依頼", RECEIPTS: "結果", LEDGERS: "台帳", PUBLIC: "一時公開" } as const;
const props = () => PropertiesService.getScriptProperties();
const need = (key: string) => { const value = props().getProperty(key); if (!value) throw new Error(`${key} が未設定です。setup を実行してください。`); return value; };
const hex = (bytes: number[]) => bytes.map(byte => ((byte + 256) % 256).toString(16).padStart(2, "0")).join("");

function http(request: HttpRequest): HttpResponse {
  const response = UrlFetchApp.fetch(request.url, {
    method: request.method.toLowerCase(), headers: request.headers ?? {}, muteHttpExceptions: true, followRedirects: false,
    ...(request.contentType ? { contentType: request.contentType } : {}), ...(request.body === undefined ? {} : { payload: request.body }),
  });
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.getAllHeaders())) headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return { status: response.getResponseCode(), headers, text: () => response.getContentText("UTF-8"), bytes: () => response.getContent() };
}
function drive(method: HttpRequest["method"], url: string, body?: string | number[], contentType?: string): HttpResponse {
  const response = http({ method, url, body, contentType, headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` } });
  if (response.status < 200 || response.status >= 300) throw new Error(`Driveとの通信に失敗しました(HTTP ${response.status})。`);
  return response;
}
const media = (id: string) => `${DRIVE}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`;
const json = (response: HttpResponse) => JSON.parse(response.text());
const toFile = (file: any): DriveFile => ({
  id: file.id, name: file.name, mimeType: file.mimeType, parentId: file.parents?.[0] ?? "", trashed: !!file.trashed, createdTime: file.createdTime,
  sha256: file.sha256Checksum, size: file.size === undefined ? undefined : Number(file.size), owner: file.owners?.[0]?.emailAddress,
  width: file.imageMediaMetadata?.width ?? file.videoMediaMetadata?.width, height: file.imageMediaMetadata?.height ?? file.videoMediaMetadata?.height,
  durationMs: file.videoMediaMetadata?.durationMillis === undefined ? undefined : Number(file.videoMediaMetadata.durationMillis),
});
function list(folderId: string): DriveFile[] {
  const files: DriveFile[] = [];
  let page = "";
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const reply = json(drive("GET", `${DRIVE}?q=${q}&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=${encodeURIComponent(`nextPageToken,files(${FIELDS})`)}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`));
    files.push(...reply.files.map(toFile));
    page = reply.nextPageToken ?? "";
  } while (page);
  return files;
}
function create(parent: string | null, name: string, mimeType: string, content?: string | number[]): string {
  const id = json(drive("POST", `${DRIVE}?fields=id`, JSON.stringify({ name, mimeType, ...(parent ? { parents: [parent] } : {}) }), "application/json")).id as string;
  if (content !== undefined) drive("PATCH", `${UPLOAD}/${id}?uploadType=media`, content, mimeType);
  return id;
}

/**
 * 読んだ JSON の控え。04 の納品は溜まり続けるので、毎回全部を読み直すと通信回数の上限に近づく。
 * 中身のハッシュが同じときだけ使う。壊れていても読み直すだけで、判断には影響しない。
 */
function textCache() {
  type Entries = Record<string, { sha: string; text: string }>;
  let old: Entries = {};
  try { old = JSON.parse(drive("GET", media(need("CACHE"))).text()); } catch { /* 読み直す */ }
  const used: Entries = {};
  let changed = false;
  return {
    read(id: string, sha?: string) {
      if (sha && old[id]?.sha === sha) return (used[id] = old[id]).text;
      const text = drive("GET", media(id)).text();
      if (sha) { used[id] = { sha, text }; changed = true; }
      return text;
    },
    save() { if (changed) try { drive("PATCH", `${UPLOAD}/${need("CACHE")}?uploadType=media`, JSON.stringify(used), "application/json"); } catch { /* 次回また読む */ } },
  };
}

const ports = (cache: ReturnType<typeof textCache>): Ports => ({
  now: () => Date.now(),
  uuid: () => Utilities.getUuid(),
  sha256: value => hex(typeof value === "string"
    ? Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, value, Utilities.Charset.UTF_8) : Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, value)),
  http,
  drive: {
    list,
    get(id) { try { return toFile(json(drive("GET", `${DRIVE}/${encodeURIComponent(id)}?supportsAllDrives=true&fields=${encodeURIComponent(FIELDS)}`))); } catch { return null; } },
    text: cache.read,
    bytes: id => drive("GET", media(id)).bytes(),
    // 依頼書は、中身が空のまま A04 に見えないように、書き終えてから名前を付ける。
    create(folderId, name, content) {
      const id = create(folderId, `_作成中_${name}`, "application/json", content);
      drive("PATCH", `${DRIVE}/${id}`, JSON.stringify({ name }), "application/json");
      return id;
    },
    publish(source: Media, asJpeg: boolean) {
      const folder = need("PUBLIC"), bytes = drive("GET", media(source.fileId)).bytes();
      const id = asJpeg ? create(folder, "tmp.jpg", "image/jpeg", Utilities.newBlob(bytes, source.mime).getAs("image/jpeg").getBytes()) : create(folder, "tmp", source.mime, bytes);
      drive("POST", `${DRIVE}/${id}/permissions`, JSON.stringify({ role: "reader", type: "anyone" }), "application/json");
      return { id, url: `https://drive.google.com/uc?export=download&id=${id}` };
    },
    remove(id) {
      // 消してよいのは、このスクリプトが「一時公開」に作った複製だけ。
      if (json(drive("GET", `${DRIVE}/${id}?fields=parents`)).parents?.[0] !== need("PUBLIC")) throw new Error("一時公開の複製ではありません。");
      drive("DELETE", `${DRIVE}/${id}`);
    },
  },
  sheet(id, name) {
    const range = SpreadsheetApp.openById(id).getSheetByName(name)?.getDataRange();
    if (!range) throw new Error(`シート「${name}」が見つかりません。`);
    const links = range.getRichTextValues(), formulas = range.getFormulas();
    return range.getDisplayValues().map((row, r) => row.map((text, c) => ({ text, url: links[r]?.[c]?.getLinkUrl() ?? /https:\/\/[^"')\s]+/.exec(formulas[r]?.[c] ?? "")?.[0] })));
  },
  secret: { get: name => props().getProperty(name), set: (name, value) => props().setProperty(name, value) },
  googleToken: () => ScriptApp.getOAuthToken(),
  owner: () => Session.getEffectiveUser().getEmail(),
});

/** 台帳。読んだときから誰かが書き換えていれば、上書きせずに止まる。 */
function ledgerFile(env: Env) {
  const id = need(env === "live" ? "LEDGER_LIVE" : "LEDGER_SIM");
  const revision = () => json(drive("GET", `${DRIVE}/${id}?fields=headRevisionId,trashed`));
  let head = "";
  return {
    load(): Ledger {
      const info = revision();
      if (info.trashed) throw new Error("台帳がゴミ箱にあります。元に戻してください。");
      head = info.headRevisionId;
      const ledger = JSON.parse(drive("GET", media(id)).text()) as Ledger;
      if (ledger.schema !== "bridge-radio.engine.ledger.v1") throw new Error("台帳の形式が違います。");
      if (ledger.engineId !== need("ENGINE_ID")) throw new Error("この台帳は別のエンジンが使っています。二重に動かさないでください。");
      return ledger;
    },
    save(ledger: Ledger) {
      if (revision().headRevisionId !== head) throw new Error("台帳がほかの処理に書き換えられました。中断します。");
      ledger.rev++;
      head = json(drive("PATCH", `${UPLOAD}/${id}?uploadType=media&fields=headRevisionId`, JSON.stringify(ledger), "application/json")).headRevisionId;
    },
  };
}

/** 台帳の控えを曜日ごとに1つ、7日分。Drive の版の履歴は数時間で流れてしまうため。 */
function backup(env: Env) {
  const now = new Date(Date.now() + 9 * 3_600_000), today = `${env}:${now.toISOString().slice(0, 10)}`;
  if (props().getProperty("BACKUP_DAY") === today) return;
  const name = `控え-${env}-${now.getUTCDay()}.json`, content = drive("GET", media(need(env === "live" ? "LEDGER_LIVE" : "LEDGER_SIM"))).text();
  const existing = list(need("LEDGERS")).find(file => file.name === name);
  if (existing) drive("PATCH", `${UPLOAD}/${existing.id}?uploadType=media`, content, "application/json");
  else create(need("LEDGERS"), name, "application/json", content);
  props().setProperty("BACKUP_DAY", today);
}

function config(): Config {
  const overrides = JSON.parse(props().getProperty("CONFIG") || "{}") as Partial<Config>;
  const sheetId = props().getProperty("MANGA_SHEET_ID");
  return { ...defaults, ...overrides, postingFolder: props().getProperty("POSTING_FOLDER") ?? "",
    intakeFolders: [need("INTAKE"), ...(props().getProperty("EXTRA_INTAKE_FOLDERS") ?? "").split(",").map(id => id.trim()).filter(Boolean)],
    mangaQueue: sheetId ? { spreadsheetId: sheetId, sheet: props().getProperty("MANGA_SHEET_NAME") || "漫画投稿キュー" } : null,
    folders: { requests: need("REQUESTS"), receipts: need("RECEIPTS"), commands: need("COMMANDS") } };
}
const mail = (subject: string, body: string) => { if (props().getProperty("ALERTS") === "on") MailApp.sendEmail(Session.getEffectiveUser().getEmail(), `【投稿エンジン】${subject}`, body); };

/** 定期実行の入口。 */
export function tick(): string {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return "前の処理が続いているため見送りました。";
  const started = Date.now();
  try {
    const live = liveNetworks(props().getProperty("LIVE")), env: Env = live.length ? "live" : "sim";
    const file = ledgerFile(env), cache = textCache();
    const status = run({ ports: ports(cache), config: config(), env, live, load: file.load, save: file.save, alert: mail, deadline: started + 270_000,
      writeStatus: (value: EngineStatus) => { drive("PATCH", `${UPLOAD}/${need("STATUS")}?uploadType=media`, JSON.stringify(value), "application/json"); } });
    cache.save();
    backup(env);
    props().setProperty("LAST_ERROR", "");
    return `${env === "live" ? "本番" : "模擬"}: ${status.jobs.length}件、要対応 ${status.attention.length}件、${status.tickMs}ms`;
  } catch (error) {
    // 台帳が読めないときは何も送らない。空の台帳から始め直すと、全部をもう一度投稿してしまう。
    const message = redact(error instanceof Error ? error.message : String(error));
    if (props().getProperty("LAST_ERROR") !== message) { props().setProperty("LAST_ERROR", message); mail("停止しています", message); }
    throw new Error(message);
  } finally { lock.releaseLock(); }
}

/** 最初に1回だけ。エンジン用のフォルダと台帳を作る。2回目以降は、足りないものだけ作る。 */
export function setup(): string {
  const p = props();
  const ensure = (key: string, make: () => string) => { let value = p.getProperty(key); if (!value) p.setProperty(key, value = make()); return value; };
  const folder = "application/vnd.google-apps.folder";
  const root = ensure("ROOT", () => create(null, ROOT, folder));
  for (const [key, name] of Object.entries(FOLDERS)) ensure(key, () => create(root, name, folder));
  const engineId = ensure("ENGINE_ID", () => Utilities.getUuid());
  for (const env of ["sim", "live"] as const) ensure(env === "live" ? "LEDGER_LIVE" : "LEDGER_SIM",
    () => create(need("LEDGERS"), `engine-ledger-${env}.json`, "application/json", JSON.stringify(emptyLedger(env, engineId))));
  ensure("CACHE", () => create(need("LEDGERS"), "engine-cache.json", "application/json", "{}"));
  ensure("STATUS", () => create(root, "engine-status.json", "application/json", "{}"));
  return `準備できました。「${ROOT}」フォルダを確認してください。`;
}
export function startSchedule(): string {
  stopSchedule();
  ScriptApp.newTrigger("tick").timeBased().everyMinutes(10).create();
  return "10分ごとの定期実行を始めました。";
}
export function stopSchedule(): string {
  for (const trigger of ScriptApp.getProjectTriggers()) if (trigger.getHandlerFunction() === "tick") ScriptApp.deleteTrigger(trigger);
  return "定期実行を止めました。";
}
/** 緊急停止。定期実行を外し、台帳にも停止を書く。媒体側の予約は残るので、必要なら画面から取り消す。 */
export function emergencyStop(): string {
  stopSchedule();
  drive("POST", `${DRIVE}?fields=id`, JSON.stringify({ name: "STOP", mimeType: "text/plain", parents: [need("COMMANDS")] }), "application/json");
  return "停止しました。再開するときは「操作」フォルダの STOP を消し、startSchedule を実行してください。";
}
