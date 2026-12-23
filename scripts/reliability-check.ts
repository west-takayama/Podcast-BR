// 失敗の内訳が、予算台帳から正しく読み取れるか。
//
// 「エラーが多い」という報告に、これまで内訳を答えられなかった。
// 原因ごとに打つ手が違う(混雑は待つ、1日の上限は待っても戻らない、
// 応答が読めないなら頼む量を減らす)ので、取り違えると対処を誤る。
//
// 実行: npx tsx scripts/reliability-check.ts
import { classifyFailure, reliability, reliabilityAsText, CAUSE_REMEDY, type FailureCause } from "../src/modules/budget/reliability";
import { observeGeminiRequest } from "../src/adapters/geminiObservability";
import { getTimings, clearTimings } from "../src/lib/timing";
import type { BudgetState, LedgerEntry } from "../src/modules/budget/ledger";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);

let serial = 0;
/** 台帳の1件。試験で効く項目だけ指定し、残りは既定で埋める。 */
function entry(over: Partial<LedgerEntry> = {}): LedgerEntry {
  const at = over.at ?? NOW - HOUR;
  return {
    id: `e${++serial}`,
    at,
    month: "2026-12",
    mode: "free",
    state: "free",
    purpose: "metadata",
    attempt: 1,
    reserved: 0,
    estimate: 0,
    elapsedMs: 1000,
    finishedAt: at + 1000,
    status: 200,
    success: true,
    ...over,
  } as LedgerEntry;
}

const state = (entries: LedgerEntry[]): BudgetState =>
  ({ settings: {}, entries, operating: [], actual: {} }) as unknown as BudgetState;

console.log("=== 原因の割り当て ===");
{
  const cases: [string, Partial<LedgerEntry>, FailureCause, string][] = [
    ["1分の上限", { status: 429 }, "1分あたりの上限", ""],
    ["1日の上限", { status: 429 }, "1日あたりの上限", '{"quotaId":"GenerateRequestsPerDayPerProjectPerModel"}'],
    ["混雑 503", { status: 503 }, "混雑", ""],
    ["混雑 500", { status: 500 }, "混雑", ""],
    ["モデル廃止 404", { status: 404 }, "モデルが使えない", ""],
    ["キー 401", { status: 401 }, "キー・権限", ""],
    ["権限 403", { status: 403 }, "キー・権限", ""],
    ["要求の形 400", { status: 400 }, "応答が読めない", ""],
    ["タイムアウト", { status: undefined, error: "TimeoutError" }, "タイムアウト", ""],
    ["通信切断", { status: undefined, error: "NetworkError" }, "通信切断", ""],
    ["利用者の中断", { status: undefined, error: "AbortError" }, "中断", ""],
    ["安全フィルタ", { status: 200, error: "ProviderStopped" }, "安全フィルタ", ""],
    ["読めない応答", { status: 200, error: "UnreadableResponse" }, "応答が読めない", ""],
    ["出力が途中で終了", { status: 200, error: "MaxTokens" }, "出力が途中で終了", ""],
  ];
  for (const [name, over, want, body] of cases) {
    const got = classifyFailure(over as LedgerEntry, body);
    check(name, got === want, got === want ? got : `${got}(期待 ${want})`);
  }
  // 番号を先に見る。文面の言い回しが変わっても分類は動かない
  check("状態番号が文面より優先される",
    classifyFailure({ status: 503, error: "NetworkError" }) === "混雑");
  check("全ての原因に打ち手が書いてある",
    Object.keys(CAUSE_REMEDY).length >= 12, `${Object.keys(CAUSE_REMEDY).length}種類`);
}

console.log("\n=== 成功率の数え方 ===");
{
  const r = reliability(state([
    entry(), entry(), entry(), entry(),                       // 成功4
    entry({ status: 503, success: false }),                   // 混雑1
    entry({ status: 429, success: false }),                   // 上限1
  ]), 30, NOW);
  check("要求数", r.requests === 6, String(r.requests));
  check("失敗数", r.failures === 2, String(r.failures));
  check("成功率", r.successRate !== null && Math.abs(r.successRate - 4 / 6) < 1e-9,
    `${((r.successRate ?? 0) * 100).toFixed(1)}%`);
  check("内訳は多い順", r.causes[0].count >= (r.causes[1]?.count ?? 0));
}

console.log("\n=== 失敗に数えてはいけないもの ===");
{
  // キャッシュで済んだ要求は通信していない。分母に入れると実態より良く見える
  const withCache = reliability(state([
    entry({ state: "cache", elapsedMs: 0 }),
    entry({ status: 503, success: false }),
  ]), 30, NOW);
  check("キャッシュは分母に入れない", withCache.requests === 1, `${withCache.requests}件`);

  // まだ返ってきていないものも数えない
  const withPending = reliability(state([
    entry({ state: "pending", finishedAt: undefined, status: undefined, success: undefined }),
    entry(),
  ]), 30, NOW);
  check("返事待ちは分母に入れない", withPending.requests === 1, `${withPending.requests}件`);

  // 利用者が止めたものは失敗ではない
  const withCancel = reliability(state([
    entry(), entry(),
    entry({ status: undefined, error: "AbortError", success: false }),
  ]), 30, NOW);
  check("中断は失敗に数えない", withCancel.failures === 0, `${withCancel.failures}件`);
  check("中断は別に数える", withCancel.cancelled === 1, `${withCancel.cancelled}件`);
  check("中断は成功率の分母からも外す", withCancel.successRate === 1,
    `${((withCancel.successRate ?? 0) * 100).toFixed(0)}%`);
}

console.log("\n=== 期間で絞る ===");
{
  const r = reliability(state([
    entry({ at: NOW - 2 * HOUR, finishedAt: NOW - 2 * HOUR }),
    entry({ at: NOW - 40 * 24 * HOUR, finishedAt: NOW - 40 * 24 * HOUR, status: 503, success: false }),
  ]), 30, NOW);
  check("30日より古いものは入らない", r.requests === 1 && r.failures === 0,
    `要求${r.requests} 失敗${r.failures}`);
}

console.log("\n=== 所要時間と再試行の重さ ===");
{
  const r = reliability(state([
    entry({ elapsedMs: 1000 }), entry({ elapsedMs: 2000 }), entry({ elapsedMs: 3000 }),
    entry({ elapsedMs: 4000 }), entry({ elapsedMs: 100000 }),
  ]), 30, NOW);
  check("中央値", r.medianMs === 3000, `${r.medianMs}ms`);
  check("95パーセンタイル", r.p95Ms === 100000, `${r.p95Ms}ms`);

  // 同じ操作を3回投げて3回目で通った = 成功1件あたり3回
  const op = "op-1";
  const retried = reliability(state([
    entry({ operationId: op, status: 503, success: false } as Partial<LedgerEntry>),
    entry({ operationId: op, status: 503, success: false } as Partial<LedgerEntry>),
    entry({ operationId: op, status: 200, success: true } as Partial<LedgerEntry>),
  ]), 30, NOW);
  check("成功1件あたりの要求数", retried.attemptsPerSuccess === 3,
    String(retried.attemptsPerSuccess));
}

console.log("\n=== 処理ごとの内訳 ===");
{
  const r = reliability(state([
    entry({ purpose: "metadata" }), entry({ purpose: "metadata", status: 503, success: false }),
    entry({ purpose: "captions" }), entry({ purpose: "captions" }),
  ]), 30, NOW);
  const meta = r.byPurpose.find((p) => p.purpose === "metadata");
  const cap = r.byPurpose.find((p) => p.purpose === "captions");
  check("処理ごとに分かれる", r.byPurpose.length === 2, `${r.byPurpose.length}種類`);
  check("metadata の成功率", meta?.successRate === 0.5, `${meta?.successRate}`);
  check("captions の成功率", cap?.successRate === 1, `${cap?.successRate}`);
  check("失敗が多い順に並ぶ", r.byPurpose[0].purpose === "metadata", r.byPurpose[0].purpose);
}

console.log("\n=== 貼って渡せる形 ===");
{
  const text = reliabilityAsText(reliability(state([
    entry(), entry({ status: 503, success: false }), entry({ status: 429, success: false }),
  ]), 30, NOW));
  console.log(text.split("\n").map((l) => `    ${l}`).join("\n"));
  check("成功率が入る", /成功率/.test(text));
  check("原因と件数が入る", /混雑 1件/.test(text));
  check("打ち手が添えてある", text.includes(CAUSE_REMEDY["混雑"]));
  check("処理ごとの内訳が入る", /metadata/.test(text));

  const empty = reliabilityAsText(reliability(state([]), 30, NOW));
  check("記録が無くても落ちない", empty.includes("ありません"), empty);
}

console.log("\n=== 観測側が残す名前と、分類の噛み合い ===");
{
  // 分類は台帳の error 名を読む。観測側が実際にその名前で残していなければ、
  // 分類だけ正しくても意味がない。ここで両者を突き合わせる
  const reply = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  const emitted = async (body: unknown): Promise<string | undefined> => {
    clearTimings();
    await observeGeminiRequest({ purpose: "metadata", model: "gemini-3-flash" }, () => Promise.resolve(reply(body)));
    return getTimings().find((t) => t.stage === "gemini-usage")?.errorType;
  };

  const maxTokens = await emitted({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "{" }] } }] });
  check("長さ上限は MaxTokens として残る", maxTokens === "MaxTokens", String(maxTokens));
  check("長さ上限が「出力が途中で終了」に割り当たる",
    classifyFailure({ status: 200, error: maxTokens }) === "出力が途中で終了");

  const safety = await emitted({ candidates: [{ finishReason: "SAFETY" }] });
  check("安全フィルタは Safety として残る", safety === "Safety", String(safety));
  check("安全フィルタが「安全フィルタ」に割り当たる",
    classifyFailure({ status: 200, error: safety }) === "安全フィルタ");

  const other = await emitted({ candidates: [{ finishReason: "RECITATION" }] });
  check("それ以外の停止は ProviderStopped のまま", other === "ProviderStopped", String(other));

  const ok = await emitted({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "{}" }] } }] });
  check("正常終了は印を付けない", ok === undefined, String(ok));
}

console.log(failures === 0 ? "\n✅ ALL OK\n" : `\n❌ ${failures} 件失敗\n`);
process.exit(failures === 0 ? 0 : 1);
