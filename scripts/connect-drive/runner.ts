import { videoProfileNames } from "../../src/lib/video/profiles";
import { ConnectRunFailure } from "../../src/modules/connect/failure";
import { chooseDriveItem, loadDriveLibraries, inspectDriveConfig, requestDriveToken, validDriveConfig, writeDriveConfig } from "../../src/lib/driveOAuth";
import { DriveSaveError, verifyCandidateFolder } from "../../src/lib/driveSave";
import { presetNames, type Instruction } from "../../src/modules/connect/contract";
import { connectDrive } from "../../src/modules/connect/drive";
import { connectStore, executorId, instructionJournalKey, type Journal } from "../../src/modules/connect/journal";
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
let sourceNeedsGrant = false;
let selectedFileId: string | undefined;
let available: { fileId: string; instruction: Instruction }[] = [];
const jobs = document.getElementById("jobs") as HTMLSelectElement;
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
  button("refresh-jobs").disabled = dirty || !connection || !folder;
  jobs.disabled = dirty || !connection || !folder;
  button("grant-source").hidden = !sourceNeedsGrant || !instruction?.sourceDriveId || instruction.executorId !== device;
  source.closest("label")!.hidden = !!instruction?.sourceDriveId;
  button("execute").disabled = dirty || !folder || !instruction || instruction.executorId !== device || (!instruction.sourceDriveId && !source.files?.length);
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
      if (error instanceof ConnectRunFailure && error.detail.code === "source-access-required") sourceNeedsGrant = true;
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
  if (folder) await refreshJobs(signal);
  else status("PickerでCONNECTフォルダを選択してください。");
});
on("folder", async signal => {
  await chooseDriveItem(config, token(), signal, { folder: true, title: "BRIDGE RADIO CONNECTを選択してください。", allowedId: folderId });
  folder = await verifyCandidateFolder(token(), signal, folderId);
  if (folder) await refreshJobs(signal);
  else status("フォルダへのアクセスを確認できません。");
});
function showInstruction(value?: Instruction, fileId?: string) {
  if (selectedFileId !== fileId || instruction?.sourceDriveId !== value?.sourceDriveId) sourceNeedsGrant = false;
  selectedFileId = fileId;
  instruction = value;
  link.hidden = true;
  const summary = document.getElementById("summary")!;
  if (!value) summary.textContent = "";
  else {
    const { title, description, episodeId, jobId, shorts, feature, captions } = value;
    const direction = value.direction;
    const extra = direction ? [
      `制作プリセット ${presetNames[direction.preset]}`,
      ...(shorts || feature ? [`映像 ${videoProfileNames[direction.videoProfile ?? "retro"]}`,
        ...(!direction.videoProfile || direction.videoProfile === "retro" ? ["TikTok・Reels用は本部の指示でSNS向け高画質を選択してください。"] : [])] : []),
      `MP3 ${direction.outputs.mp3 ? "あり" : "なし"} / タイトル生成 ${direction.outputs.title ? "あり" : "なし"} / 説明文生成 ${direction.outputs.description ? "あり" : "なし"} / SNS投稿文 ${direction.outputs.social ? "あり" : "なし"}`,
      ...(direction.theme ? [`選定テーマ ${direction.theme}`] : []),
      ...direction.ranges.map(range => `指定区間 ${range.startMs / 1000}〜${range.endMs / 1000}秒`),
    ] : [];
    summary.textContent = [title, description, `回ID ${episodeId} / ジョブ ${jobId}`,
      `ショート 最大${shorts}本 / 横長 ${feature ? "あり" : "なし"} / 字幕 ${captions ? "あり" : "なし"}`, ...extra].join("\n");
    status(value.executorId !== device ? "他の端末に割り当てられた指示です。"
      : value.sourceDriveId ? "確認後に制作を開始するとDrive音源を照合します。" : "照合用の配信音源を選択してください。");
  }
  update();
}

async function refreshJobs(signal: AbortSignal) {
  const list = await connectDrive(folderId, token(), signal).list(device!);
  const selected = jobs.value;
  available = list.jobs;
  const options = await Promise.all(available.map(async ({ instruction: value }) => {
    const journal = await connectStore<Journal>(instructionJournalKey(value));
    const mark = journal?.input.jobId !== value.jobId ? "" : journal.receipt?.saved ? " · 保存済み" : " · 再開可能";
    return new Option(`${value.title}（${value.jobId}）${mark}`, value.jobId);
  }));
  jobs.replaceChildren(new Option("指示を選択", ""), ...options);
  if (available.some(value => value.instruction.jobId === selected)) jobs.value = selected;
  // A list refresh does not silently change the instruction the operator reviewed.
  status(`承認済み指示 ${available.length}件。${list.skipped ? ` 確認対象外 ${list.skipped}件。` : ""}${list.partial ? " 一覧上限に達しました。" : ""} 新規指示が見えない場合はPickerで選んでください。`);
}
on("refresh-jobs", refreshJobs);
jobs.onchange = () => {
  const selected = available.find(value => value.instruction.jobId === jobs.value);
  showInstruction(selected?.instruction, selected?.fileId);
};
on("instruction", async signal => {
  const id = await chooseDriveItem(config, token(), signal, { folder: false, title: "CONNECTの指示JSONを選択してください。", query: "connect-instruction-" });
  showInstruction(await connectDrive(folderId, token(), signal).read(id), id);
});
on("grant-source", async signal => {
  await chooseDriveItem(config, token(), signal, { folder: false, allowedId: instruction!.sourceDriveId,
    title: "指示に指定されたDrive音源を選択してください。", mimeTypes: "audio/mpeg,audio/mp3,audio/wav,audio/x-wav,audio/wave,audio/vnd.wave,application/octet-stream" });
  sourceNeedsGrant = false;
  status("Drive音源を指定しました。制作開始時にハッシュを照合します。");
});
on("execute", async signal => {
  const current = await connectDrive(folderId, token(), signal).read(selectedFileId!);
  if (JSON.stringify(current) !== JSON.stringify(instruction)) {
    showInstruction(current, selectedFileId);
    throw new Error("指示が更新されました。内容を確認してから制作を開始してください。");
  }
  sourceNeedsGrant = false;
  const result = await runInstruction(instruction!, instruction!.sourceDriveId ? undefined : source.files?.[0], folderId, token(), signal, status);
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

const refreshVisible = () => {
  if (!document.hidden && folder && !controller && !dirty) button("refresh-jobs").click();
};
setInterval(refreshVisible, 60_000);
document.addEventListener("visibilitychange", refreshVisible);
