import { DriveSaveError } from "../../lib/driveSave";

export type ConnectStage = "journal" | "source-access" | "source-download" | "source-storage" | "source-hash" |
  "source-decode" | "gemini-upload" | "gemini-copy" | "mp3-render" | "candidate-audio" | "gemini-candidates" | "caption-audio" | "gemini-captions" |
  "caption-alignment" | "mp4-capability" | "mp4-render" | "drive-save" | "publisher-save" | "result-save";

export class ConnectFailure extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "ConnectFailure"; }
}

const knownNames = new Set(["AbortError", "TimeoutError", "NotSupportedError", "QuotaExceededError", "EncodingError",
  "InvalidStateError", "NotAllowedError", "NotFoundError", "OperationError", "SecurityError", "TypeError", "DataError", "BudgetError"]);

export function connectErrorCode(error: unknown) {
  if (error instanceof ConnectFailure) return error.code;
  if (error instanceof DriveSaveError) return "drive-http-" + error.status;
  return error instanceof Error && knownNames.has(error.name) ? error.name : "unexpected";
}

export type FailureDetail = { stage: ConnectStage; code: string; elapsedMs: number; stageElapsedMs: number; observedAt: string };
export class ConnectRunFailure extends Error {
  constructor(readonly detail: FailureDetail, message: string) { super(message); this.name = "ConnectRunFailure"; }
}
