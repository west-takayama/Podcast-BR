import type { HttpRequest, HttpResponse, Outcome, Ports } from "../core/types";

/** 記録・画面・メールに出す文字列から認証情報を落とす。 */
export const redact = (value: string) => value
  .replace(/(access_token|refresh_token|client_secret|upload_id|key)=[^&\s"']+/gi, "$1=***")
  .replace(/Bearer\s+[\w.~+/=-]+/gi, "Bearer ***").replace(/\b(EAA|IGA|THA|ya29\.)[\w.-]{10,}/g, "***").slice(0, 300);

export type Reply = { response: HttpResponse; body: Record<string, any> };
/** 応答が無い(通信断)場合は null。届いたかどうかは分からない。 */
export function call(ports: Ports, request: HttpRequest): Reply | null {
  let response: HttpResponse;
  try { response = ports.http(request); } catch { return null; }
  let body: Record<string, any> = {};
  try { body = JSON.parse(response.text()) ?? {}; } catch { /* 本文が無い・JSONでない */ }
  return { response, body };
}
export const ok = (reply: Reply | null): reply is Reply & { ok?: true } => !!reply && reply.response.status >= 200 && reply.response.status < 300;
const detail = (reply: Reply) => redact(String(reply.body.error?.error_user_msg ?? reply.body.error?.message ?? reply.response.text()).slice(0, 200));

/**
 * まだ何も公開されない準備段階の失敗。やり直しても二重にならない。
 * 4xx は内容か権限の問題なので繰り返さない(429 と 408 だけは待てば通る)。
 */
export function prepFailure(reply: Reply | null, what: string): Outcome {
  if (!reply) return { kind: "rejected", note: `${what}: 通信できませんでした。`, retry: true };
  const { status } = reply.response;
  return { kind: "rejected", note: `${what}(HTTP ${status}): ${detail(reply)}`, retry: status >= 500 || status === 429 || status === 408 };
}
/** 公開そのものの失敗。はっきり断られたとき以外は、公開された可能性を残す。 */
export function publishFailure(reply: Reply | null, what: string): Outcome {
  if (!reply || reply.response.status >= 500 || reply.response.status === 408) return { kind: "unknown", note: `${what}の応答を確認できません。照合するまで再送しません。` };
  return prepFailure(reply, what);
}
export const query = (values: Record<string, string>) => Object.entries(values).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
