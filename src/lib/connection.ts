/**
 * 通信が戻るまで待つ。
 *
 * iPhone は別のアプリへ移ると通信を切る。圏外や画面オフのまま送り直しても同じ所で切れるので、
 * つながって画面に戻るのを待ってから続ける。待ちすぎないよう上限を置き、過ぎたら一度試す。
 */
export async function waitForConnection(signal?: AbortSignal, offlineLimitMs = 300_000, hiddenLimitMs = 30_000): Promise<void> {
  const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  signal?.throwIfAborted();
  if (!offline() && !hidden()) return;
  await new Promise<void>((resolve, reject) => {
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      globalThis.removeEventListener?.("online", check);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", check);
      signal?.removeEventListener("abort", abort);
      settle();
    };
    const check = () => { if (!offline() && !hidden()) finish(resolve); };
    const abort = () => finish(() => reject(signal!.reason));
    const timer = setTimeout(() => finish(resolve), offline() ? offlineLimitMs : hiddenLimitMs);
    globalThis.addEventListener?.("online", check);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", check);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
