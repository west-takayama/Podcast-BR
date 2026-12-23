import { useState } from "react";
import { readBudget } from "../modules/budget/store";
import { CAUSE_REMEDY, reliability, reliabilityAsText, type Reliability } from "../modules/budget/reliability";

/**
 * 生成の成功率と、失敗の内訳。
 *
 * 「エラーが多い」という報告に対して、これまで内訳を答えられなかった。
 * 混雑なのか、無料枠の上限なのか、応答が読めなかったのか。原因ごとに
 * 打つ手がまったく違うのに、分からないまま推測で手当てをしていた。
 *
 * 隣の「処理時間の診断」は**このタブの直近60件**で、再読み込みすると消える。
 * こちらは予算台帳(端末内のIndexedDB)を読むので、**再読み込みしても残る**。
 * 新しい記録の仕組みは作らず、既にある台帳を集計するだけにしてある。
 */
export default function ReliabilityDiagnostics() {
  const [data, setData] = useState<Reliability | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [message, setMessage] = useState("");

  const load = async () => {
    setState("loading");
    try {
      setData(reliability(await readBudget(), 30));
      setState("idle");
    } catch {
      setState("error");
    }
  };

  const copy = async () => {
    if (!data) return;
    const text = reliabilityAsText(data);
    try {
      await navigator.clipboard.writeText(text);
      setMessage("内訳をコピーしました。");
    } catch {
      setMessage("下の内訳を長押しし、全選択してコピーしてください。");
    }
  };

  const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);
  const sec = (v: number | null) => (v === null ? "—" : `${(v / 1000).toFixed(1)}秒`);

  return (
    <details
      className="fold section-fold"
      onToggle={(e) => {
        if ((e.currentTarget as HTMLDetailsElement).open && state === "idle" && !data) void load();
      }}
    >
      <summary>生成の成功率と失敗の内訳（直近30日）</summary>
      <p className="muted">
        予算台帳から数えています。再読み込みしても残ります。端末の中だけに保存され、外部には送りません。
        音声、生成文、APIキーは含みません。
      </p>

      {state === "loading" && <p className="muted">読み込み中…</p>}
      {state === "error" && (
        <p className="muted">
          ⚠️ 台帳を読めませんでした。ブラウザーのサイトデータ設定や空き容量を確認してください。
        </p>
      )}

      {data && data.requests === 0 && (
        <p className="muted">
          直近30日に送信した要求はありません。制作を行うと、ここに成功率と失敗の内訳が出ます。
        </p>
      )}

      {data && data.requests > 0 && (
        <>
          <dl className="spec">
            <div>
              <dt>成功率</dt>
              <dd>
                <strong className={(data.successRate ?? 0) >= 0.99 ? "ok" : "warn"}>
                  {pct(data.successRate)}
                </strong>
                <span className="muted">
                  {" "}
                  要求 {data.requests}件 ・ 失敗 {data.failures}件
                  {data.cancelled > 0 && ` ・ 中断 ${data.cancelled}件(失敗には数えず)`}
                </span>
              </dd>
            </div>
            <div>
              <dt>所要時間</dt>
              <dd>
                中央値 {sec(data.medianMs)}
                <span className="muted"> ・ 95% {sec(data.p95Ms)}</span>
              </dd>
            </div>
            {data.attemptsPerSuccess !== null && (
              <div>
                <dt>再試行の重さ</dt>
                <dd>
                  成功1件あたり {data.attemptsPerSuccess.toFixed(2)}回
                  <span className="muted"> 送っています</span>
                </dd>
              </div>
            )}
          </dl>

          {data.causes.length > 0 && (
            <>
              <h3>失敗の内訳</h3>
              <dl className="spec">
                {data.causes.map((c) => (
                  <div key={c.cause}>
                    <dt>{c.cause}</dt>
                    <dd>
                      {c.count}件
                      <span className="muted"> ({(c.share * 100).toFixed(0)}%)</span>
                      <br />
                      <span className="muted">{CAUSE_REMEDY[c.cause]}</span>
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          )}

          <h3>処理ごと</h3>
          <dl className="spec">
            {data.byPurpose.map((p) => (
              <div key={p.purpose}>
                <dt>{p.purpose}</dt>
                <dd>
                  成功率 {pct(p.successRate)}
                  <span className="muted"> ・ 要求 {p.total}件 ・ 失敗 {p.failed}件</span>
                </dd>
              </div>
            ))}
          </dl>

          <div className="row-buttons">
            <button type="button" onClick={copy}>
              内訳をコピー
            </button>
            <button type="button" onClick={() => void load()}>
              数え直す
            </button>
          </div>
          <p role="status">{message}</p>
        </>
      )}
    </details>
  );
}
