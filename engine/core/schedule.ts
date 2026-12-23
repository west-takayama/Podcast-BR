import { isActive } from "../../src/modules/publisher/engineContract";
import { fromJst, localDate, monthOf } from "../../src/modules/publisher/model";
import type { Config, Job, Ledger, Network, Series } from "./types";

export { fromJst, localDate, monthOf };
export const DAY = 86_400_000;
/** 予定時刻からこれ以上遅れたら、黙って公開せずに決め直す。 */
export const LATE_MS = 3 * 3_600_000;
export const jst = (at: number) => localDate(at) + ":00+09:00";

/** その投稿先・シリーズで埋まっている日(日本時間)。エンジン外の予約も数える。 */
function occupied(ledger: Ledger, series: Series, network: Network, except?: string) {
  const days = new Set<string>();
  for (const job of Object.values(ledger.jobs)) {
    if (job.id !== except && job.series === series && job.network === network && job.at && isActive(job.state)) days.add(localDate(job.at).slice(0, 10));
  }
  for (const past of ledger.past) if (past.network === network && past.series === series) days.add(localDate(past.at).slice(0, 10));
  return days;
}

/** 1日1本。いちばん早く空いている日の、決まった時刻。 */
export function nextSlot(config: Config, ledger: Ledger, job: Pick<Job, "id" | "series" | "network">, earliest: number): number | null {
  const time = config.slots[job.series][job.network];
  if (!time) return null;
  const taken = occupied(ledger, job.series, job.network, job.id);
  for (let day = 0; day < 400; day++) {
    const date = localDate(earliest + day * DAY).slice(0, 10);
    const at = fromJst(`${date}T${time}`);
    if (at >= earliest && !taken.has(date)) return at;
  }
  return null;
}

/** Metricool の無料枠。SNSごと・予定日の月ごとに1本と数える。 */
export function metricoolUse(ledger: Ledger, month: string, except?: string) {
  const by: Partial<Record<Network, number>> = {};
  let used = ledger.quotaExtra[month] ?? 0;
  const count = (network: Network) => { used++; by[network] = (by[network] ?? 0) + 1; };
  for (const job of Object.values(ledger.jobs)) {
    if (job.id !== except && job.route === "metricool" && isActive(job.state) && job.at && monthOf(job.at) === month) count(job.network);
  }
  for (const past of ledger.past) if (past.metricool && monthOf(past.at) === month) count(past.network);
  return { used, by };
}
/** 残り枠。ほかの投稿先のために取り置いた分は差し引く。 */
export function metricoolLeft(config: Config, ledger: Ledger, job: Pick<Job, "id" | "network" | "at">) {
  const { used, by } = metricoolUse(ledger, monthOf(job.at), job.id);
  let left = config.metricoolLimit - used;
  for (const [network, reserve] of Object.entries(config.metricoolReserve) as [Network, number][]) {
    if (network !== job.network) left -= Math.max(0, reserve - (by[network] ?? 0));
  }
  return left;
}
