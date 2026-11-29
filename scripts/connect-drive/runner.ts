import { chooseDriveItem, loadDriveLibraries, inspectDriveConfig, requestDriveToken, validDriveConfig, writeDriveConfig } from "../../src/lib/driveOAuth";
import { DriveSaveError, verifyCandidateFolder } from "../../src/lib/driveSave";
import type { Instruction } from "../../src/modules/connect/contract";
import { connectDrive } from "../../src/modules/connect/drive";
import { executorId } from "../../src/modules/connect/journal";
import { runInstruction } from "../../src/modules/connect/production";

const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const status = (text: string) => { document.getElementById("status")!.textContent = text; };
const controls = document.getElementById("actions") as HTMLFieldSetElement;
const link = document.getElementById("result") as HTMLAnchorElement;
const source = document.getElementById("source") as HTMLInputElement;
let known = inspectDriveConfig();
let config = known.config;
let inMemory = false;
let dirty = false;
let libraries: "idle" | "loading" | "ready" | "failed" = "idle";
let deviceError = false;
const fields = ["clientId", "project", "pickerKey"] as const;
const field = (id: typeof fields[number]) => document.getElementById(id) as HTMLInputElement;
const settings = document.getElementById("google-settings") as HTMLDetailsElement;
const configStatus = (text: string) => { document.getElementById("config-status")!.textContent = text; };
const folderId = import.meta.env.VITE_CONNECT_FOLDER_ID?.trim() ?? "";
let connection: Awaited<ReturnType<typeof requestDriveToken>> | undefined;
let folder = false;
let instruction: Instruction | undefined;
let controller: AbortController | undefined;
let device: string | undefined;

function update() {
  const reason = deviceError ? "端末IDを取得できません。サイトデータの許可を確認してください。"
    : !device ? "実行端末IDを確認中です。"
    : !/^[A-Za-z0-9_-]{10,128}$/.test(folderId) ? "試験環境の専用Driveフォルダが未設定です。"
    : dirty ? "入力したGoogle接続設定を保存するか、この画面だけで使ってください。"
    : !validDriveConfig(config) ? ({
      missing: "このブラウザにGoogle接続設定がありません。上の設定から入力してください。",
      invalid: "保存済みのGoogle接続設定の形式が無効です。上の設定で確認してください。",
      unavailable: "このブラウザでサイトデータを読み取れません。上の設定から入力してください。",
      saved: "Google接続設定を確認してください。",
    })[known.state]
    : libraries === "loading" || libraries === "idle" ? "Google接続機能を読み込んでいます。"
    : libraries === "failed" ? "Google接続機能を読み込めませんでした。「読み込みを再試行」を押してください。"
    : "";
  document.getElementById("connect-reason")!.textContent = reason;
  button("connect").disabled = !!reason;
  button("retry-libraries").hidden = libraries !== "failed";
  button("folder").disabled = dirty || !connection || folder;
  button("instruction").disabled = dirty || !connection || !folder;
  button("execute").disabled = dirty || !folder || !instruction || instruction.executorId !== device || !source.files?.length;
}

function token() {
  if (!connection || connection.expiresAt <= Date.now()) {
    connection = undefined;
    folder = false;
    throw new Error("Googleに再接続してください。");
  }
  return connection.token;
}

function on(id: string, action: (signal: AbortSignal) => Promise<void>) {
  button(id).onclick = async () => {
    controller = new AbortController();
    controls.disabled = true;
    (document.getElementById("settings-fields") as HTMLFieldSetElement).disabled = true;
    button("cancel").disabled = false;
    try {
      await action(controller.signal);
    } catch (error) {
      if (error instanceof DriveSaveError && error.status === 401) {
        connection = undefined;
        folder = false;
      }
      status(error instanceof Error ? error.message : "処理に失敗しました。");
    } finally {
      controller = undefined;
      controls.disabled = false;
      (document.getElementById("settings-fields") as HTMLFieldSetElement).disabled = false;
      button("cancel").disabled = true;
      update();
    }
  };
}

on("connect", async signal => {
  connection = await requestDriveToken(config.clientId, false);
  folder = await verifyCandidateFolder(token(), signal, folderId);
  status(folder ? "接続しました。指示を選べます。" : "PickerでCONNECTフォルダを選択してください。");
});
on("folder", async signal => {
  await chooseDriveItem(config, token(), signal, { folder: true, title: "BRIDGE RADIO CONNECTを選択してください。", allowedId: folderId });
  folder = await verifyCandidateFolder(token(), signal, folderId);
  status(folder ? "指示を選べます。" : "フォルダへのアクセスを確認できません。");
});
on("instruction", async signal => {
  instruction = undefined;
  link.hidden = true;
  const summary = document.getElementById("summary")!;
  summary.textContent = "";
  const id = await chooseDriveItem(config, token(), signal, { folder: false, title: "CONNECTの指示JSONを選択してください。" });
  instruction = await connectDrive(folderId, token(), signal).read(id);
  const { title, description, episodeId, jobId, shorts, feature, captions } = instruction;
  summary.textContent = [title, description, `回ID ${episodeId} / ジョブ ${jobId}`,
    `ショート 最大${shorts}本 / 横長 ${feature ? "あり" : "なし"} / 字幕 ${captions ? "あり" : "なし"}`].join("\n");
  status(instruction.executorId === device ? "照合用の配信音源を選択してください。" : "他の端末に割り当てられた指示です。");
});
on("execute", async signal => {
  const result = await runInstruction(instruction!, source.files![0], folderId, token(), signal, status);
  link.href = "https://drive.google.com/open?id=" + encodeURIComponent(result.driveFileId);
  link.hidden = false;
  status("生成・Drive保存が完了しました。配信は未承認です。");
});
button("cancel").onclick = () => controller?.abort();
source.onchange = update;
async function prepare() {
  if (!validDriveConfig(config) || libraries === "loading" || libraries === "ready") { update(); return; }
  libraries = "loading";
  update();
  try {
    await loadDriveLibraries();
    libraries = "ready";
  } catch {
    libraries = "failed";
  }
  update();
}

function showStored() {
  known = inspectDriveConfig();
  config = known.config;
  for (const id of fields) field(id).value = config[id];
  configStatus(known.state === "saved" ? "このブラウザに保存済みの設定を読み戻しました。" : "");
  if (!validDriveConfig(config)) settings.open = true;
  void prepare();
}

function apply(draft: typeof config, temporary: boolean) {
  config = draft;
  dirty = false;
  inMemory = temporary;
  connection = undefined;
  folder = false;
  button("session-config").hidden = true;
  configStatus(temporary ? "この画面だけで設定を使用中です。画面を閉じると消えます。"
    : "Google接続設定を保存し、同じ値の読み戻しを確認しました。");
  void prepare();
}

function save(temporary: boolean) {
  const draft = { clientId: field("clientId").value.trim(), project: field("project").value.trim(), pickerKey: field("pickerKey").value.trim() };
  if (!validDriveConfig(draft)) {
    configStatus("OAuthクライアントID、数字のみのプロジェクト番号、Picker用キーの形式を確認してください。");
    return;
  }
  if (!temporary) {
    try { writeDriveConfig(draft); }
    catch {
      configStatus("サイトデータへの保存・読み戻しに失敗しました。入力はこの画面に残っています。");
      button("session-config").hidden = false;
      return;
    }
  }
  apply(draft, temporary);
}

for (const id of fields) field(id).oninput = () => { dirty = true; update(); };
button("save-config").onclick = () => save(false);
button("session-config").onclick = () => save(true);
button("retry-libraries").onclick = () => void prepare();
window.addEventListener("pageshow", () => { if (!dirty && !inMemory && !controller) showStored(); });
window.addEventListener("storage", event => {
  if (!dirty && !inMemory && !controller && event.storageArea === localStorage) {
    connection = undefined;
    folder = false;
    showStored();
  }
});
showStored();
void executorId().then(id => {
  device = id;
  document.getElementById("executor")!.textContent = id;
  update();
}).catch(() => { deviceError = true; update(); });
