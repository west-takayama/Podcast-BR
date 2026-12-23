// 失敗の内訳を、既存の予算台帳から読み取る。
//
// 「エラーが多い」という報告に対し、こちらは内訳を答えられなかった。
// 混雑なのか、無料枠の上限なのか、応答が読めなかったのか。原因ごとに
// 打つ手がまったく違うのに、分からないまま推測で手当てをしていた。
//
// データ自体は既にある。予算台帳(IndexedDB)は要求ごとに purpose・model・
// attempt・status・error・elapsedMs・success を残していて、再読み込みでも
// 消えない。足りないのは集計と提示だけだった。新しい記録の仕組みは作らない。
//
// ここは読むだけで、台帳には何も書かない。

import type { BudgetState, LedgerEntry } from "./ledger";

/**
 * 失敗の原因。**打つ手が変わる単位**で分ける。
 * 指示書 S01 が挙げた原因に対応させてある。
 */
export type FailureCause =
  | "1分あたりの上限"
  | "1日あたりの上限"
  | "混雑"
  | "タイムアウト"
  | "通信切断"
  | "モデルが使えない"
  | "キー・権限"
  | "応答が読めない"
  | "出力が途中で終了"
  | "安全フィルタ"
  | "中断"
  | "その他";

/** 原因ごとの打ち手。画面にそのまま出す。 */
export const CAUSE_REMEDY: Record<FailureCause, string> = {
  "1分あたりの上限": "60秒で戻る。自動で待って投げ直している",
  "1日あたりの上限": "その日は戻らない。別のモデルへ替える",
  "混雑": "モデルごとに起きる。空いているモデルへ移る",
  "タイムアウト": "応答が返らなかった。通信か、要求が重すぎる",
  "通信切断": "回線側。電波の良い場所で試し直す",
  "モデルが使えない": "廃止や未対応。設定でモデルを選び直す",
  "キー・権限": "APIキーの設定を確認する",
  "応答が読めない": "返ってきた形が想定と違う。項目を減らして再挑戦する",
  "出力が途中で終了": "返す量が多すぎる。項目を減らす",
  "安全フィルタ": "内容の一部が引っかかった。押し直すと通ることがある",
  "中断": "利用者が止めた。失敗ではない",
  "その他": "分類できていない。記録の本文を確認する",
};

/**
 * 1件の失敗を原因に割り当てる。
 *
 * **HTTP の状態番号を先に見る。** 文面の言い回しは変わりうるが、番号は変わらない。
 * 番号が無い(通信前に落ちた)ときだけ error 名で判断する。
 */
export function classifyFailure(entry: Pick<LedgerEntry, "status" | "error">, body = ""): FailureCause {
  const { status, error } = entry;

  // 通信まで届かなかったもの
  if (status === undefined) {
    if (error === "TimeoutError") return "タイムアウト";
    if (error === "AbortError") return "中断";
    if (error === "NetworkError") return "通信切断";
    return "その他";
  }

  if (status === 429) {
    // 1分と1日は戻り方がまったく違う。混ぜると、戻らない枠を待たせることになる
    return /per[\s_-]?day|\bdaily\b/i.test(body) ? "1日あたりの上限" : "1分あたりの上限";
  }
  if (status === 404) return "モデルが使えない";
  if (status === 401 || status === 403) return "キー・権限";
  if (status >= 500 && status <= 504) return "混雑";

  // 2xx でも中身が使えないことがある。観測側が error として印を付けている
  if (status >= 200 && status < 300) {
    if (error === "MaxTokens") return "出力が途中で終了";
    // SAFETY と、それ以外の停止理由(RECITATION など)。どちらも
    // 「押し直すと通ることがある」という同じ打ち手になる
    if (error === "Safety" || error === "ProviderStopped") return "安全フィルタ";
    if (error === "UnreadableResponse") return "応答が読めない";
    return error ? "応答が読めない" : "その他";
  }
  if (status === 400) return "応答が読めない";
  return "その他";
}

export interface CauseCount {
  cause: FailureCause;
  count: number;
  /** 失敗のうちこの原因が占める割合(0〜1)。 */
  share: number;
}

export interface PurposeStat {
  purpose: string;
  total: number;
  failed: number;
  /** 成功率(0〜1)。送信した要求のうち 2xx かつ中身が使えたもの。 */
  successRate: number;
}

export interface Reliability {
  /** 集計した期間(日)。 */
  days: number;
  /** 送信した要求の数。キャッシュで済んだもの・予約だけのものは含めない。 */
  requests: number;
  failures: number;
  /** 成功率(0〜1)。要求が1件も無ければ null。 */
  successRate: number | null;
  /** 中断(利用者が止めたもの)の数。失敗率からは外す。 */
  cancelled: number;
  causes: CauseCount[];
  byPurpose: PurposeStat[];
  /** 所要時間の中央値と95パーセンタイル(ミリ秒)。成功したものだけ。 */
  medianMs: number | null;
  p95Ms: number | null;
  /** 成功1件あたりに投げた要求の数。再試行の重さが分かる。 */
  attemptsPerSuccess: number | null;
}

const percentile = (sorted: number[], p: number): number | null => {
  if (sorted.length === 0) return null;
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[at];
};

/**
 * 送信を伴った要求だけを見る。
 *
 * キャッシュで済んだもの(state: "cache")は通信していないので、成功率の
 * 分母に入れると実態より良く見える。まだ返ってきていないもの(pending)も外す。
 */
const isSent = (entry: LedgerEntry): boolean =>
  entry.state !== "cache" && entry.state !== "pending" && entry.finishedAt !== undefined;

export function reliability(state: BudgetState, days = 30, now = Date.now()): Reliability {
  const since = now - days * 24 * 60 * 60_000;
  const sent = state.entries.filter((e) => isSent(e) && (e.finishedAt ?? e.at) >= since);

  const cancelled = sent.filter((e) => e.error === "AbortError").length;
  // 利用者が止めたものは失敗ではない。成功率の計算から外す
  const judged = sent.filter((e) => e.error !== "AbortError");
  const failed = judged.filter((e) => !e.success);

  const counts = new Map<FailureCause, number>();
  for (const e of failed) {
    const cause = classifyFailure(e);
    counts.set(cause, (counts.get(cause) ?? 0) + 1);
  }
  const causes: CauseCount[] = [...counts.entries()]
    .map(([cause, count]) => ({ cause, count, share: failed.length ? count / failed.length : 0 }))
    .sort((a, b) => b.count - a.count);

  const purposes = new Map<string, { total: number; failed: number }>();
  for (const e of judged) {
    const slot = purposes.get(e.purpose) ?? { total: 0, failed: 0 };
    slot.total++;
    if (!e.success) slot.failed++;
    purposes.set(e.purpose, slot);
  }
  const byPurpose: PurposeStat[] = [...purposes.entries()]
    .map(([purpose, s]) => ({
      purpose,
      total: s.total,
      failed: s.failed,
      successRate: s.total ? (s.total - s.failed) / s.total : 0,
    }))
    .sort((a, b) => b.failed - a.failed || b.total - a.total);

  const durations = judged
    .filter((e) => e.success && typeof e.elapsedMs === "number")
    .map((e) => e.elapsedMs as number)
    .sort((a, b) => a - b);

  // 1回の操作は operationId でまとまる。再試行を含めて何回投げたかを見る
  const succeededOperations = new Set(
    judged.filter((e) => e.success).map((e) => e.operationId ?? e.id),
  );
  const attemptsForSucceeded = judged.filter(
    (e) => succeededOperations.has(e.operationId ?? e.id),
  ).length;

  return {
    days,
    requests: judged.length,
    failures: failed.length,
    successRate: judged.length ? (judged.length - failed.length) / judged.length : null,
    cancelled,
    causes,
    byPurpose,
    medianMs: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    attemptsPerSuccess: succeededOperations.size
      ? attemptsForSucceeded / succeededOperations.size
      : null,
  };
}

const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);
const ms = (v: number | null) => (v === null ? "—" : `${(v / 1000).toFixed(1)}秒`);

/** そのまま貼って渡せる形。原因を切り分けるのに要る事実だけ。 */
export function reliabilityAsText(r: Reliability): string {
  if (r.requests === 0) return `直近${r.days}日: 送信した要求はありません。`;
  const lines = [
    `直近${r.days}日 — 要求 ${r.requests}件 / 失敗 ${r.failures}件 / 成功率 ${pct(r.successRate)}`,
    `所要時間 中央値 ${ms(r.medianMs)} / 95% ${ms(r.p95Ms)}` +
      (r.attemptsPerSuccess === null ? "" : ` / 成功1件あたり ${r.attemptsPerSuccess.toFixed(2)}回`) +
      (r.cancelled ? ` / 中断 ${r.cancelled}件(失敗には数えず)` : ""),
  ];
  if (r.causes.length) {
    lines.push("", "失敗の内訳");
    for (const c of r.causes) {
      lines.push(`  ${c.cause} ${c.count}件 (${(c.share * 100).toFixed(0)}%) — ${CAUSE_REMEDY[c.cause]}`);
    }
  }
  if (r.byPurpose.length) {
    lines.push("", "処理ごと");
    for (const p of r.byPurpose) {
      lines.push(`  ${p.purpose} ${p.total}件 / 失敗 ${p.failed}件 / 成功率 ${pct(p.successRate)}`);
    }
  }
  return lines.join("\n");
}
