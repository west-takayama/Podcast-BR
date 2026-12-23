// 投稿エンジン。定期実行のたびに tick を1回呼ぶ。
//
//   停止の確認 → 操作 → 結果の照合 → 取り込み → 計画(検査・経路・日時・承認) → 送信 → 指標 → 状態の書き出し
//
// 二重投稿を防ぐ約束:
//   ・送る前に「送信中」を台帳へ書き終えてから送る
//   ・「送信中」のまま残っていたら、送れたかもしれないものとして照合する。再送はしない
//   ・「結果不明」から自動で再送することは無い。未投稿だと確かめられたときだけ戻す
import { COMMAND_TTL_MS, networkLabels, networks, parseCommand, routeLabels, seriesLabels, seriesNames, type EngineStatus, type Env, type Network, type StatusJob } from "../../src/modules/publisher/engineContract";
import { inspect, postText } from "./checks";
import { readIntake } from "./intake";
import { applyCommand, claimExternal, conflict, fingerprint, isOpen, move, upsert } from "./ledger";
import { DAY, jst, LATE_MS, localDate, metricoolLeft, metricoolUse, monthOf, nextSlot } from "./schedule";
import type { Config, Context, Job, Ledger, Outcome, Ports, Provider, Route } from "./types";
import { manual, simulate } from "../providers/local";
import { meta, refreshTokens } from "../providers/meta";
import { applyReceipt, metricool } from "../providers/metricool";
import { redact } from "../providers/http";
import { youtube } from "../providers/youtube";

const real: Record<Route, Provider> = { metricool, youtube, meta, manual };
const BACKOFF = [10, 30, 120].map(minutes => minutes * 60_000);
const MAX_ATTEMPTS = 3;

export type Deps = {
  ports: Ports; config: Config; env: Env;
  /** 本番投稿を許可した投稿先。模擬では使わない。 */
  live: Network[];
  load: () => Ledger; save: (ledger: Ledger) => void;
  writeStatus: (status: EngineStatus) => void;
  alert: (subject: string, body: string) => void;
  /** この実行を打ち切る時刻。Apps Script は6分で止められるため、余裕を持って自分で終える。 */
  deadline: number;
};

export function tick(deps: Deps): EngineStatus {
  const { ports, config, env, live } = deps;
  const started = ports.now();
  const ledger = deps.load();
  if (ledger.env !== env) throw new Error("模擬と本番の台帳が食い違っています。設定を確認してください。");
  const attention: string[] = [];
  const persist = () => deps.save(ledger);
  const hasTime = () => ports.now() < deps.deadline;
  const provider = (route: Route) => env === "sim" && route !== "manual" ? simulate(route, real[route]) : real[route];

  // ── 停止 ──
  // フォルダに「STOP」で始まる名前のものを置くだけでも止まる。STUDIO が開けないときの最後の手段。
  const listCommands = () => ports.drive.list(config.folders.commands);
  const stopFile = () => listCommands().some(file => /^stop/i.test(file.name));
  const commandFiles = listCommands();
  let halted = commandFiles.some(file => /^stop/i.test(file.name));
  const blocked = () => halted || !!ledger.paused;
  const contextOf = (job?: Job): Context => {
    let bytes: number[] | undefined;
    return {
      ports, config, persist,
      mayPublish: () => !blocked() && !(halted = halted || stopFile()),
      asset() {
        if (!job?.media) return [];
        if (!bytes) try { bytes = ports.drive.bytes(job.media.fileId); } catch { throw new AssetError("素材を読めませんでした。", true); }
        if (ports.sha256(bytes) !== job.media.sha256) throw new AssetError("素材が承認後に変更されています。投稿を止めました。", false);
        return bytes;
      },
    };
  };

  const settle = (job: Job, outcome: Outcome) => {
    const now = ports.now();
    job.checkedAt = now;
    if (outcome.kind === "same") return;
    const note = redact(outcome.note);
    if (outcome.kind === "rejected") {
      const again = outcome.retry && job.attempts < MAX_ATTEMPTS;
      move(job, again ? "ready" : "failed", now, note);
      job.reasons = [note];
      if (again) { job.retryAt = now + BACKOFF[Math.min(job.attempts, BACKOFF.length) - 1]; job.external = { publicCopy: job.external.publicCopy }; }
      return;
    }
    let kind = outcome.kind, reason = note;
    // 媒体が別の投稿と同じIDを返した。どちらが本物か決められないので、人の照合に回す。
    if (job.external.postId) try { claimExternal(ledger, job, job.external.postId); } catch (error) { kind = "unknown"; reason = (error as Error).message; }
    move(job, kind, now, reason);
    job.reasons = kind === "unknown" ? [reason] : [];
  };
  const guarded = (action: () => Outcome): Outcome => {
    try { return action(); } catch (error) {
      if (error instanceof AssetError) return { kind: "rejected", note: error.message, retry: error.retry };
      return { kind: "unknown", note: `途中で止まりました: ${error instanceof Error ? error.message : "原因不明"}` };
    }
  };
  const safely = (job: Job, action: () => void) => {
    try { action(); } catch (error) { attention.push(`「${job.title}」(${networkLabels[job.network]}): ${error instanceof Error ? redact(error.message) : "処理できませんでした。"}`); }
  };
  const jobs = () => Object.values(ledger.jobs);
  const cancel = (job: Job) => {
    settle(job, guarded(() => provider(job.route!).cancel(job, contextOf(job))));
    if (job.state !== "cancelled") attention.push(`「${job.title}」(${networkLabels[job.network]})の取消は未確認です。${job.route === "metricool" ? "Metricool Plannerで取り消し、結果を記録してください。" : "媒体の画面で確認してください。"}`);
  };

  // ── 操作 ──
  for (const file of commandFiles.filter(entry => /^command-.*\.json$/.test(entry.name)).sort((a, b) => a.createdTime.localeCompare(b.createdTime))) {
    if (ledger.commands[file.id]) continue;
    // 期限切れの操作は二度と効かないので、処理済みの記録はそれより少し長く残せば足りる。
    if (ports.now() - Date.parse(file.createdTime) > COMMAND_TTL_MS) continue;
    ledger.commands[file.id] = ports.now();
    try {
      if (file.owner && file.owner !== ports.owner()) throw new Error("本人以外が作った操作ファイルです。");
      const command = parseCommand(JSON.parse(ports.drive.text(file.id)));
      if (command.env !== env) throw new Error("模擬と本番が違う操作です。");
      if (Math.abs(ports.now() - Date.parse(command.issuedAt)) > COMMAND_TTL_MS) throw new Error("期限切れの操作です。");
      const result = applyCommand(ledger, command, ports.now());
      if (result.cancel) cancel(result.cancel);
      if (result.withdraw) for (const job of jobs().filter(entry => ["handoff", "processing", "scheduled"].includes(entry.state))) cancel(job);
    } catch (error) { attention.push(`操作 ${file.name}: ${error instanceof Error ? error.message : "読み取れません。"}`); }
  }
  for (const [id, at] of Object.entries(ledger.commands)) if (ports.now() - at > 2 * COMMAND_TTL_MS) delete ledger.commands[id];

  // ── 結果の照合 ──
  const receipts = config.folders.receipts ? ports.drive.list(config.folders.receipts).filter(entry => entry.name.endsWith(".json")) : [];
  ledger.receipts = Object.fromEntries(receipts.filter(file => ledger.receipts[file.id]).map(file => [file.id, ledger.receipts[file.id]]));
  for (const file of receipts) {
    if (ledger.receipts[file.id]) continue;
    ledger.receipts[file.id] = ports.now();
    try {
      if (file.owner && file.owner !== ports.owner()) throw new Error("本人以外が作った結果ファイルです。");
      applyReceipt(ledger, JSON.parse(ports.drive.text(file.id)), ports.now());
    } catch (error) { attention.push(`結果 ${file.name}: ${error instanceof Error ? error.message : "読み取れません。"}`); }
  }
  const checking = jobs().filter(job => ["sending", "handoff", "processing", "scheduled", "unknown"].includes(job.state)).sort((a, b) => (a.checkedAt ?? 0) - (b.checkedAt ?? 0));
  for (const job of checking) {
    if (!hasTime()) break;
    // 遠い予約は6時間おきに見れば足りる。
    if (job.state === "scheduled" && ports.now() < job.at && ports.now() - (job.checkedAt ?? 0) < 6 * 3_600_000) continue;
    safely(job, () => settle(job, guarded(() => provider(job.route!).check(job, contextOf(job)))));
  }

  // ── 取り込み ──
  const intake = readIntake(ports, config);
  if (intake.mangaRead && config.mangaQueue) ledger.past = [...ledger.past.filter(past => past.source !== "漫画投稿キュー"), ...intake.past];
  const rejected = [...intake.rejected];
  const seen = new Set<string>();
  for (const item of intake.items) {
    seen.add(JSON.stringify([item.network, item.postId]));
    const reason = upsert(ports, config, ledger, item, ports.now());
    if (reason) rejected.push({ name: `${item.title}(${networkLabels[item.network]})`, reason });
  }

  // ── 計画 ──
  const open = jobs().filter(isOpen).sort((a, b) => a.series.localeCompare(b.series) || a.order - b.order || a.id.localeCompare(b.id));
  for (const job of open) safely(job, () => plan(job, seen.has(JSON.stringify([job.network, job.postId]))));

  function plan(job: Job, present: boolean) {
    const now = ports.now();
    const hold = (reasons: string[]) => {
      // 承認済みなら日時を残す。一時的な保留のたびに承認を取り直させない。
      if (job.timing === "auto" && !job.approval) job.at = 0;
      job.reasons = reasons;
      delete job.route;
      move(job, "held", now, reasons[0]);
    };
    const taken = conflict(ledger, job);
    if (taken) return hold([taken]);
    // 入口が読めなかっただけの回に、素材が消えたと決めつけない。
    if (!present && intake.complete) return hold(["素材が取り込み元から無くなっています。"]);
    if (env === "live" && !live.includes(job.network)) return hold([`${networkLabels[job.network]}への本番投稿は許可されていません。`]);
    const mode = ledger.modes[job.series];
    const reasons: string[] = [];
    const before = { at: job.at, route: job.route };
    for (const route of mode === "manual" ? ["manual" as const] : config.routes[job.network]) {
      const channel = provider(route);
      job.at = before.at;
      const earliest = now + channel.notice;
      // 承認を待つ間に予定が近づいただけなら、日時を動かさない(承認した日時と変わってしまうため)。
      const usable = job.at >= earliest || (before.route === route && channel.catchUp && job.at > now - LATE_MS);
      if (!usable) {
        if (job.timing === "fixed") {
          reasons.push(`${routeLabels[route]}: ${job.at < now ? "予定時刻を過ぎています" : "予定時刻までの余裕が足りません"}。日時を決め直してください。`);
          continue;
        }
        const slot = nextSlot(config, ledger, job, earliest);
        if (!slot) { reasons.push(`${seriesLabels[job.series]}の${networkLabels[job.network]}投稿時刻が設定されていません。`); break; }
        job.at = slot;
      }
      const why = channel.unavailable(job, contextOf(job));
      const problems = [...(why ? [why] : []), ...inspect(job, route)];
      if (route === "metricool" && metricoolLeft(config, ledger, job) <= 0) problems.push(`${monthOf(job.at)}のMetricool無料枠(${config.metricoolLimit}本)に空きがありません。`);
      if (!problems.length) { job.route = route; break; }
      reasons.push(...problems.map(problem => `${routeLabels[route]}: ${problem}`));
      delete job.route;
    }
    if (!job.route) { job.at = before.at; return hold(shared(reasons)); }
    job.reasons = job.retryAt && job.retryAt > now ? job.reasons : [];
    const print = fingerprint(ports, job);
    const automatic = mode === "manual" ? { by: "投稿者", source: "手動投稿" } : mode === "auto" ? { by: "CEO", source: "完全自動(方式の設定)" } : job.grant;
    if (job.approval?.fingerprint !== print) job.approval = automatic ? { ...automatic, at: now, fingerprint: print } : undefined;
    if (job.approval) move(job, "ready", now, `承認: ${job.approval.source}`);
    else move(job, "approval", now, `${jst(job.at)} の承認待ち`);
  }
  persist();

  // ── 送信 ──
  const due = jobs().filter(job => job.state === "ready").sort((a, b) => a.at - b.at);
  for (const job of due) {
    if (blocked() || !hasTime()) break;
    const now = ports.now(), channel = provider(job.route!);
    if (now < job.at - channel.lead || (job.retryAt && now < job.retryAt)) continue;
    // 既存の予約を読めていない間は、重なっているか判断できないので送らない。
    if (job.network === "instagram" && !intake.mangaRead) { attention.push("漫画投稿キューを読めないため、Instagramへの送信を止めています。"); continue; }
    if (!contextOf(job).mayPublish()) break;
    safely(job, () => {
      job.attempts++;
      job.sentAt = now;
      delete job.retryAt;
      move(job, "sending", now, `${routeLabels[job.route!]}へ送信(${job.attempts}回目)`);
      persist();
      settle(job, guarded(() => channel.send(job, contextOf(job))));
      persist();
    });
  }

  // ── 指標 ──
  if (env === "live") attention.push(...refreshTokens(contextOf()));
  for (const job of jobs().filter(entry => entry.state === "published" && ports.now() - entry.at < 30 * DAY && ports.now() - (entry.metrics?.at ?? 0) > 20 * 3_600_000).slice(0, 20)) {
    if (!hasTime()) break;
    safely(job, () => {
      const measured = provider(job.route!).measure?.(job, contextOf(job));
      if (measured) job.metrics = { ...measured, at: ports.now() };
    });
  }

  // 台帳は二重投稿の記録なので消さない。古いものは、照合に要る項目だけを残して軽くする。
  for (const job of jobs()) if (["published", "cancelled", "failed"].includes(job.state) && ports.now() - (job.history[job.history.length - 1]?.at ?? 0) > 60 * DAY && job.copy.text) {
    job.copy = { ...job.copy, text: "", hashtags: [] };
    job.history = job.history.slice(-2);
  }

  // ── 状態 ──
  const status = snapshot(deps, ledger, attention, rejected, halted, started);
  ledger.alerted = notify(deps, status, ledger.alerted);
  persist();
  deps.writeStatus(status);
  return status;
}

/** 素材の確認で止まった。まだ何も送っていない。 */
class AssetError extends Error { constructor(message: string, readonly retry: boolean) { super(message); } }
/** 経路ごとに同じ理由が並ぶときは1つにまとめる。 */
function shared(reasons: string[]) {
  const text = (reason: string) => reason.replace(/^[^:]+: /, "");
  return [...new Set(reasons.map(reason => reasons.filter(other => text(other) === text(reason)).length > 1 ? text(reason) : reason))];
}

export function snapshot(deps: Pick<Deps, "ports" | "config" | "env" | "live">, ledger: Ledger, notes: string[], rejected: EngineStatus["rejected"], halted: boolean, started: number): EngineStatus {
  const { ports, config, env, live } = deps;
  const now = ports.now(), all = Object.values(ledger.jobs);
  const attention = [...new Set(notes)];
  for (const job of all) {
    const name = `「${job.title}」(${networkLabels[job.network]})`;
    if (job.state === "unknown") attention.push(`${name}: 結果不明。${job.reasons[0] ?? ""}`);
    if (job.state === "failed") attention.push(`${name}: 失敗。${job.reasons[0] ?? ""}`);
    if (job.state === "handoff" && job.route === "manual") attention.push(`${name}: 手動で投稿してください。`);
    if (job.state === "handoff" && job.route === "metricool" && job.at - now < 6 * 3_600_000) attention.push(`${name}: 予定が近いのに、予約の結果が届いていません。`);
    if (job.state === "processing" && now > job.at + 3_600_000) attention.push(`${name}: 予定時刻を過ぎても公開を確認できません。`);
    if (job.state === "approval" && job.at - now < DAY) attention.push(`${name}: ${localDate(job.at).replace("T", " ")} の投稿が承認待ちです。`);
  }
  for (const past of ledger.past) if (past.source === "漫画投稿キュー" && past.state !== "published" && now - past.at > 3_600_000) {
    attention.push(`漫画投稿キュー「${past.title ?? past.ref}」: ${localDate(past.at).replace("T", " ")} の予約の公開確認が記録されていません。`);
  }
  const stock: EngineStatus["stock"] = [];
  for (const series of seriesNames) for (const network of networks) {
    if (!config.slots[series][network]) continue;
    const own = all.filter(job => job.series === series && job.network === network);
    const outside = ledger.past.filter(past => past.series === series && past.network === network && past.at > now);
    if (!own.length && !outside.length) continue;
    const future = [...own.filter(job => job.at > now && ["approval", "ready", "sending", "handoff", "processing", "scheduled"].includes(job.state)).map(job => job.at), ...outside.map(past => past.at)].sort((a, b) => a - b);
    const last = future[future.length - 1];
    // 明日から途切れずに何日分あるか。
    const dates = new Set(future.map(at => localDate(at).slice(0, 10)));
    let days = 0;
    while (dates.has(localDate(now + (days + 1) * DAY).slice(0, 10))) days++;
    stock.push({ series, network, waiting: own.filter(job => job.state === "held" || job.state === "approval").length, reserved: future.length, lastAt: last ? jst(last) : null, days });
    if (days < config.stockWarnDays && series === "manga") attention.push(`${seriesLabels[series]}の在庫が残り${days}日分です(${networkLabels[network]})。`);
  }
  if (ledger.paused || halted) attention.unshift(`緊急停止中です(${halted ? "操作フォルダにSTOPがあります" : ledger.paused!.reason})。`);
  const months = [monthOf(now), monthOf(now + 28 * DAY)].filter((month, i, list) => list.indexOf(month) === i);
  const jobs: StatusJob[] = all.filter(job => job.state !== "cancelled" || now - (job.history[job.history.length - 1]?.at ?? 0) < 7 * DAY)
    .filter(job => job.state !== "published" || now - job.at < 45 * DAY).sort((a, b) => (a.at || Infinity) - (b.at || Infinity)).slice(0, 400)
    .map(job => ({ id: job.id, postId: job.postId, series: job.series, title: job.title, network: job.network, route: job.route, state: job.state, at: job.at ? jst(job.at) : "",
      sha256: job.media?.sha256 ?? null, fingerprint: fingerprint(ports, job), reasons: job.reasons, text: postText(job.copy), mediaName: job.media?.name, review: job.review,
      approvedBy: job.approval && `${job.approval.by}・${job.approval.source}`, externalId: job.external.postId, url: job.external.url,
      updatedAt: new Date(job.history[job.history.length - 1]?.at ?? now).toISOString(), metrics: job.metrics && { ...job.metrics, at: new Date(job.metrics.at).toISOString() } }));
  return { schema: "bridge-radio.engine.status.v1", generatedAt: new Date(now).toISOString(), env, live: env === "live" ? live : [],
    paused: ledger.paused ? { at: new Date(ledger.paused.at).toISOString(), reason: ledger.paused.reason } : halted ? { at: new Date(now).toISOString(), reason: "STOPファイル" } : null,
    modes: ledger.modes, folders: { commands: config.folders.commands, intake: config.intakeFolders[0] ?? "" }, stock,
    quota: months.map(month => ({ month, used: metricoolUse(ledger, month).used, limit: config.metricoolLimit })),
    attention, rejected, jobs, analytics: env === "live" ? analyticsRows(all) : [], tickMs: ports.now() - started };
}

/** STUDIO の経営分析が読む形。公開以来の累計なので、期間集計とは混ぜない。 */
function analyticsRows(jobs: Job[]) {
  const names = { views: "plays", likes: "likes", comments: "comments", shares: "shares" } as const;
  return jobs.flatMap(job => {
    if (!job.metrics || !job.external.postId || !/^[A-Za-z0-9_-]{1,100}$/.test(job.external.postId)) return [];
    const at = new Date(job.metrics.at).toISOString(), date = localDate(job.metrics.at).slice(0, 10);
    return (Object.keys(names) as (keyof typeof names)[]).filter(name => job.metrics![name] !== undefined).map(name => ({
      platform: job.network, source: "platform-api", quality: "measured", metric: names[name], definition: `platform-${names[name]}`, start: date, end: date,
      acquiredAt: at, unit: "count", value: job.metrics![name], entity: job.external.postId, basis: "lifetime", postedAt: new Date(job.at).toISOString(),
    }));
  });
}

/** 同じ内容を何度も知らせない。内容が変わったときだけ1通。 */
function notify(deps: Deps, status: EngineStatus, previous: string) {
  const current = deps.ports.sha256(JSON.stringify([...status.attention].sort()));
  if (current !== previous && status.attention.length) deps.alert(`要対応 ${status.attention.length}件`, status.attention.map(line => `・${line}`).join("\n"));
  return current;
}
