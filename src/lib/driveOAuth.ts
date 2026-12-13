import { CANDIDATE_FOLDER_ID, POSTING_FOLDER_ID } from "./driveSave";

export interface DriveConfig { clientId: string; project: string; pickerKey: string }
const CONFIG_KEY = "studio-drive-public-config";
export const emptyDriveConfig: DriveConfig = { clientId: "", project: "", pickerKey: "" };

export function validDriveConfig(config: DriveConfig) {
  return typeof config.clientId === "string" && /^[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(config.clientId) &&
    typeof config.project === "string" && /^\d+$/.test(config.project) &&
    typeof config.pickerKey === "string" && /^[\w-]+$/.test(config.pickerKey);
}

export function inspectDriveConfig(): { config: DriveConfig; state: "saved" | "missing" | "invalid" | "unavailable" } {
  let raw: string | null;
  try { raw = localStorage.getItem(CONFIG_KEY); }
  catch { return { config: emptyDriveConfig, state: "unavailable" }; }
  if (raw === null) return { config: emptyDriveConfig, state: "missing" };
  try {
    const config = JSON.parse(raw) as DriveConfig | null;
    if (config && validDriveConfig(config)) {
      const { clientId, project, pickerKey } = config;
      return { config: { clientId, project, pickerKey }, state: "saved" };
    }
  } catch { /* The stored value is invalid JSON. */ }
  return { config: emptyDriveConfig, state: "invalid" };
}

export function readDriveConfig(): DriveConfig {
  return inspectDriveConfig().config;
}

export function writeDriveConfig(config?: DriveConfig) {
  if (config && !validDriveConfig(config)) throw new Error("Google接続設定の入力形式を確認してください。");
  const verifyError = "Google接続設定を保存・読み戻しできません。この画面のサイトデータ設定を確認してください。";
  try {
    if (!config) {
      localStorage.removeItem(CONFIG_KEY);
      if (inspectDriveConfig().state !== "missing") throw new Error();
      return;
    }
    const { clientId, project, pickerKey } = config;
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ clientId, project, pickerKey }));
    const saved = inspectDriveConfig();
    if (saved.state !== "saved" || saved.config.clientId !== clientId ||
        saved.config.project !== project || saved.config.pickerKey !== pickerKey) throw new Error();
  } catch {
    throw new Error(verifyError);
  }
}
type TokenResponse = { access_token?: string; expires_in?: number | string; error?: string };
interface TokenClient { requestAccessToken: (config: { prompt: string }) => void }
type TokenConfig = {
  client_id: string; scope: string; include_granted_scopes: boolean;
  callback: (response: TokenResponse) => void; error_callback: () => void;
};
interface PickerView {
  setIncludeFolders(value: boolean): PickerView;
  setSelectFolderEnabled(value: boolean): PickerView;
  setMimeTypes(value: string): PickerView;
  setQuery?(value: string): PickerView;
}
interface Picker {
  setVisible(value: boolean): void;
  dispose?: () => void;
}
interface PickerBuilder {
  addView(view: PickerView): PickerBuilder;
  setOAuthToken(token: string): PickerBuilder;
  setDeveloperKey(key: string): PickerBuilder;
  setAppId(id: string): PickerBuilder;
  setOrigin(origin: string): PickerBuilder;
  setTitle(title: string): PickerBuilder;
  setCallback(callback: (data: { action: string; docs?: { id: string }[] }) => void): PickerBuilder;
  build(): Picker;
}
type Google = {
  accounts: { oauth2: { initTokenClient(config: TokenConfig): TokenClient } };
  picker: {
    DocsView: new (id: string) => PickerView;
    ViewId: { FOLDERS: string; DOCS: string };
    PickerBuilder: new () => PickerBuilder;
    Action: { PICKED: string; CANCEL: string; ERROR?: string };
  };
};
const globals = window as Window & { google?: Google; gapi?: { load: (name: string, options: {
  callback: () => void; onerror: () => void; timeout: number; ontimeout: () => void;
}) => void } };

function loadScript(src: string) {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => { script.remove(); reject(new Error("Google接続機能を読み込めませんでした。")); };
    document.head.appendChild(script);
  });
}

let libraries: Promise<void> | undefined;
export function loadDriveLibraries() {
  libraries ??= Promise.all([
    globals.google?.accounts ? undefined : loadScript("https://accounts.google.com/gsi/client"),
    globals.gapi ? undefined : loadScript("https://apis.google.com/js/api.js"),
  ]).then(async () => {
    if (globals.google?.picker) return;
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error("Google Pickerを読み込めませんでした。"));
      if (!globals.gapi) { fail(); return; }
      globals.gapi.load("picker", { callback: resolve, onerror: fail, timeout: 15000, ontimeout: fail });
    });
  }).catch(error => { libraries = undefined; throw error; });
  return libraries;
}

export function requestDriveToken(clientId: string, selectAccount = false): Promise<{ token: string; expiresAt: number }> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Google認証を完了できませんでした。ポップアップとアカウント設定を確認してください。"));
    const oauth = globals.google?.accounts?.oauth2;
    if (!oauth) { fail(); return; }
    const client = oauth.initTokenClient({
      client_id: clientId,
      scope: "https://www.googleapis.com/auth/drive.file",
      include_granted_scopes: false,
      callback: response => {
        if (response.error || !response.access_token) { fail(); return; }
        resolve({ token: response.access_token, expiresAt: Date.now() + Number(response.expires_in ?? 3600) * 1000 - 30000 });
      },
      error_callback: fail,
    });
    client.requestAccessToken({ prompt: selectAccount ? "select_account" : "" });
  });
}

export function chooseDriveItem(config: DriveConfig, token: string, signal: AbortSignal, options: {
  folder: boolean; title: string; allowedId?: string; mimeTypes?: string; query?: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const api = globals.google?.picker;
    if (!api) { reject(new Error("Google Pickerが準備できていません。")); return; }
    const view = new api.DocsView(options.folder ? api.ViewId.FOLDERS : api.ViewId.DOCS).setIncludeFolders(true)
      .setSelectFolderEnabled(options.folder).setMimeTypes(options.folder ? "application/vnd.google-apps.folder" : options.mimeTypes ?? "application/json");
    if (options.query) view.setQuery?.(options.query);
    const abort = () => { finish(); reject(new DOMException("中断しました", "AbortError")); };
    const finish = () => {
      signal.removeEventListener("abort", abort);
      picker.setVisible(false);
      picker.dispose?.();
    };
    const picker = new api.PickerBuilder()
      .addView(view).setOAuthToken(token).setDeveloperKey(config.pickerKey).setAppId(config.project)
      .setOrigin(location.origin).setTitle(options.title)
      .setCallback(data => {
        if (data.action === api.Action.CANCEL) { abort(); return; }
        if (api.Action.ERROR && data.action === api.Action.ERROR) {
          finish(); reject(new Error("フォルダ選択に失敗しました。Pickerの設定を確認してください。")); return;
        }
        if (data.action !== api.Action.PICKED) return;
        finish();
        const id = data.docs?.length === 1 ? data.docs[0].id : undefined;
        if (id && (!options.allowedId || id === options.allowedId)) resolve(id);
        else reject(new Error(options.title));
      }).build();
    signal.addEventListener("abort", abort, { once: true });
    picker.setVisible(true);
  });
}

export async function chooseCandidateFolder(config: DriveConfig, token: string, signal: AbortSignal): Promise<void> {
  await chooseDriveItem(config, token, signal, {
    folder: true, title: "指定の「01_投稿候補」フォルダを選択してください。", allowedId: CANDIDATE_FOLDER_ID,
  });
}

/** One-time drive.file grant for 04_ショート動画. Only the folder with the designated ID is accepted. */
export async function choosePostingFolder(config: DriveConfig, token: string, signal: AbortSignal): Promise<void> {
  await chooseDriveItem(config, token, signal, {
    folder: true, title: "指定の「04_ショート動画」フォルダを選択してください。", allowedId: POSTING_FOLDER_ID,
  });
}
