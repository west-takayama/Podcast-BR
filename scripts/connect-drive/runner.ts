import { chooseDriveItem, loadDriveLibraries, readDriveConfig, requestDriveToken, validDriveConfig } from "../../src/lib/driveOAuth";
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
const config = readDriveConfig();
const folderId = import.meta.env.VITE_CONNECT_FOLDER_ID?.trim() ?? "";
let connection: Awaited<ReturnType<typeof requestDriveToken>> | undefined;
let folder = false;
let instruction: Instruction | undefined;
let controller: AbortController | undefined;
let device: string | undefined;

function update() {
  button("folder").disabled = !connection || folder;
  button("instruction").disabled = !connection || !folder;
  button("execute").disabled = !folder || !instruction || instruction.executorId !== device || !source.files?.length;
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
void executorId().then(async id => {
  device = id;
  document.getElementById("executor")!.textContent = id;
  if (!/^[A-Za-z0-9_-]{10,128}$/.test(folderId)) {
    status("試験環境の専用Driveフォルダが設定されていません。");
    return;
  }
  if (!validDriveConfig(config)) {
    status("同じ開発アプリの設定画面でGoogle接続情報を保存し、再度開いてください。");
    return;
  }
  await loadDriveLibraries();
  button("connect").disabled = false;
}).catch(error => status(error.message));
