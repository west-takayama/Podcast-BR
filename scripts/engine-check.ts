// 投稿エンジンの通し試験。配布する Code.gs を、偽の Drive・SNS に対して動かす。
//   node scripts/build-engine.mjs && npx tsx scripts/engine-check.ts
import { World, sha, type Fault } from "./engine-world";
import { xLength, threadsLength, composeCopy, postText } from "../engine/core/checks";
import { engineHolds, parseCommand, parsePost, parseStatus } from "../src/modules/publisher/engineContract";
import { validate } from "../src/modules/analytics/model";

let failures = 0, passed = 0;
function check(name: string, ok: unknown, detail: unknown = "") {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${detail !== "" ? ` — ${detail}` : ""}`);
  if (ok) passed++; else failures++;
}
const section = (name: string) => console.log(`\n=== ${name} ===`);
const throws = (action: () => unknown) => { try { action(); return ""; } catch (error) { return (error as Error).message; } };
const SHORTS = "folder-04-fixture";
const outside = (world: World) => world.requests.filter(request => !request.url.includes("/drive/v3/"));
const live = (networks: string, config: Record<string, unknown> = {}, now?: string) => {
  const world = new World(now);
  world.props.set("LIVE", networks);
  world.props.set("CONFIG", JSON.stringify(config));
  for (const [key, value] of Object.entries({ IG_TOKEN: "ig-token", IG_USER_ID: "1", THREADS_TOKEN: "th-token", THREADS_USER_ID: "2" })) world.props.set(key, value);
  return world;
};
const approveAll = (world: World) => { for (const job of world.status.jobs.filter(entry => entry.state === "approval")) world.command({ type: "approve", jobId: job.id, fingerprint: job.fingerprint }); };
const duplicates = (world: World) => { const keys = world.posts.map(post => `${post.network}:${post.sha}`); return keys.length - new Set(keys).size; };

section("模擬投稿: 納品から公開確認まで");
{
  const world = new World();
  world.props.set("POSTING_FOLDER", SHORTS);
  world.props.set("CONFIG", JSON.stringify({ shortNetworks: ["instagram", "tiktok", "youtube", "x", "threads"] }));
  world.post("COMIC-101", { number: 101, targets: { instagram: {}, x: {}, threads: {} } });
  const short = world.delivery("A", SHORTS);
  world.tick();
  check("最初は模擬で動き、定期実行も入っていない", world.status.env === "sim" && world.triggers.length === 0);
  check("漫画は承認待ちになり、朝7時が割り当たる", world.job("COMIC-101", "instagram")?.state === "approval" && world.job("COMIC-101", "instagram")?.at === "2026-12-29T07:00:00+09:00", world.job("COMIC-101", "instagram")?.at);
  check("権利などが未確認の納品は、承認済みでも止まる", world.job(short.postId, "youtube")?.state === "held", world.job(short.postId, "youtube")?.reasons.join(" / ").slice(0, 90));
  world.command({ type: "review", postId: short.postId, review: { rights: "confirmed", ai: "none", madeForKids: false } });
  approveAll(world);
  world.tick();
  check("確認事項を記録すると、納品を承認として進む", ["ready", "scheduled"].includes(world.job(short.postId, "youtube")!.state), world.job(short.postId, "youtube")!.approvedBy);
  world.until("2026-12-30T21:00:00+09:00", 30);
  const jobs = world.status.jobs;
  check("X以外は模擬の公開まで進む", jobs.filter(job => job.network !== "x").every(job => job.state === "published") && jobs.length === 8, jobs.map(job => `${job.network}:${job.state}`).join(" "));
  check("Xは手動投稿の依頼になる", jobs.filter(job => job.network === "x").every(job => job.state === "handoff" && job.route === "manual"));
  world.command({ type: "record", jobId: world.job("COMIC-101", "x")!.id, outcome: "published", evidence: "https://x.com/i/status/1" });
  world.tick();
  check("手動の結果を記録できる", world.job("COMIC-101", "x")!.state === "published" && world.job("COMIC-101", "x")!.url === "https://x.com/i/status/1");
  check("模擬ではSNSへ一度も通信しない", outside(world).length === 0 && world.posts.length === 0, `Drive ${world.requests.length}回 / SNS ${outside(world).length}回`);
  check("状態ファイルをSTUDIOが読める", !!parseStatus(world.status) && world.status.analytics.length === 0);
  check("setup を2回実行しても台帳は変わらない", (() => { const before = JSON.stringify(world.ledger), count = world.files.size; world.run("setup"); return before === JSON.stringify(world.ledger) && count === world.files.size; })());
}

section("承認は内容に結びつく");
{
  const world = new World();
  world.post("IMG-1", { series: "image" });
  world.tick();
  approveAll(world);
  // 承認のあと、同じ作品の文面だけを差し替える。
  const file = [...world.files.values()].find(entry => entry.name === "IMG-1.post.json")!;
  file.data = Buffer.from(file.data.toString().replace("合成の投稿文です。", "差し替えた文面です。"));
  const before = world.job("IMG-1", "instagram")!.fingerprint;
  world.tick();
  check("文面が変わったら、前の承認では送らない", world.job("IMG-1", "instagram")!.state === "approval" && world.job("IMG-1", "instagram")!.fingerprint !== before);
  world.command({ type: "approve", jobId: world.job("IMG-1", "instagram")!.id, fingerprint: before });
  world.tick();
  check("古い画面からの承認は効かない", world.job("IMG-1", "instagram")!.state === "approval");
  approveAll(world); world.tick();
  check("いまの内容を承認すると進む", ["ready", "scheduled"].includes(world.job("IMG-1", "instagram")!.state));
  world.command({ type: "mode", series: "image", mode: "auto" });
  world.post("IMG-2", { series: "image" }); world.tick();
  check("完全自動は承認なしで進む", ["ready", "scheduled"].includes(world.job("IMG-2", "instagram")!.state), world.job("IMG-2", "instagram")!.approvedBy);
  world.command({ type: "mode", series: "image", mode: "manual" });
  world.post("IMG-3", { series: "image" }); world.tick();
  check("手動は自動の経路を使わない", world.job("IMG-3", "instagram")!.route === "manual");
  world.post("IMG-4", { series: "image", review: null }); world.command({ type: "mode", series: "image", mode: "auto" }); world.tick();
  check("完全自動でも、権利・AI表示が未確認なら出さない", world.job("IMG-4", "instagram")!.state === "held", world.job("IMG-4", "instagram")!.reasons.join(" "));
}

section("既存の漫画投稿キューを引き継ぐ");
{
  const world = new World();
  const png = (n: number) => world.put("folder-manga", `${n}.png`, "image/png", `漫画${n}`, { width: 1086, height: 1448 });
  const head = ["投稿キー", "状況", "作品", "投稿先", "予約希望（JST）", "投稿文案", "非公開の完成PNG", "画像 SHA-256", "CEO公開承認の証跡", "承認時の画像 SHA-256", "承認時の予約日時", "承認時の投稿文", "処理メモ", "Metricool予約ID", "公開URL"];
  const row = (n: number, status: string, day: string, extra: { approved?: boolean; text?: string; id?: string; url?: string; note?: string } = {}) => {
    const file = png(n), at = `${day}T07:00:00+09:00`, text = extra.text ?? `#${n} 文面`, hash = sha(`漫画${n}`);
    return [`B03-COMIC-99-${String(n).padStart(3, "0")}-IG`, status, `作品${n}`, "Instagram @bridge_radio", at, text, "完成PNGを開く", hash, extra.approved ? "本チャット" : "", extra.approved ? hash : "", extra.approved ? at : "",
      extra.approved ? `#${n} 文面` : "", extra.note ?? "", extra.id ?? "", extra.url ?? ""].map((value, i) => i === 6 ? { text: value, url: `https://drive.google.com/file/d/${file}/view` } : { text: value });
  };
  world.sheet = [[{ text: "見出し" }], [{ text: "説明" }], head.map(text => ({ text })),
    row(1, "公開済", "2026-12-26", { id: "1", url: "https://www.instagram.com/p/x/" }), row(2, "予約済", "2026-12-27", { id: "2" }), row(3, "予約済", "2026-12-29", { id: "3" }), row(4, "予約済", "2026-12-30", { id: "4" }),
    row(5, "予約前照合へ", "2027-01-01", { approved: true }), row(6, "予約前照合へ", "2027-01-02", { approved: true, text: "承認後に変えた文面" }), row(7, "", "2027-01-03", { note: "要履歴照合" })];
  world.props.set("MANGA_SHEET_ID", "sheet-fixture-id");
  world.props.set("CONFIG", JSON.stringify({ reviewDefaults: { manga: { rights: "confirmed", ai: "none" } } }));
  world.post("COMIC-200", { number: 200 });
  world.post("COMIC-201", { number: 201, data: "漫画3" });
  world.tick();
  const status = world.status;
  check("予約済み・公開済みの作品は取り込まない", !status.jobs.some(job => /00[1-4]-IG$/.test(job.postId)));
  check("承認時と同じ内容の行は、承認済みとして扱う", ["ready", "scheduled"].includes(world.job("B03-COMIC-99-005-IG", "instagram")!.state), world.job("B03-COMIC-99-005-IG", "instagram")!.approvedBy);
  check("承認後に文面が変わった行は、承認待ちに戻す", world.job("B03-COMIC-99-006-IG", "instagram")!.state === "approval");
  check("「要履歴照合」の行は触らない", !world.job("B03-COMIC-99-007-IG", "instagram"));
  check("空いている最初の朝7時に入る(29・30・1・2・3日は埋まっている)", world.job("COMIC-200", "instagram")!.at === "2026-12-31T07:00:00+09:00", world.job("COMIC-200", "instagram")!.at);
  check("予約済みと同じ画像は、別名でも登録しない", !world.job("COMIC-201", "instagram") && status.rejected.some(entry => entry.reason.includes("エンジンの外で")));
  check("公開確認が抜けている予約を知らせる", status.attention.some(line => line.includes("作品2") && line.includes("公開確認")), status.attention.find(line => line.includes("作品2")));
  check("Metricoolの使用数に、既存の予約も数える", status.quota[0].used >= 4, `${status.quota[0].month} ${status.quota[0].used}/${status.quota[0].limit}`);
  check("在庫が何日続くかを数える", status.stock[0].days >= 5, `${status.stock[0].days}日`);
  world.sheet[2] = world.sheet[2].map(cell => cell.text === "状況" ? { text: "別の名前" } : cell);
  world.post("COMIC-202", { number: 202 }); world.tick(); approveAll(world); world.tick();
  check("キューを読めない間は、Instagramへ送らない", world.job("COMIC-202", "instagram")!.state === "ready" && world.status.attention.some(line => line.includes("止めています")));
}

section("無料枠と経路");
{
  const world = live("instagram,tiktok,youtube", { metricoolReserve: { tiktok: 8 } }, "2026-12-31T08:00:00+09:00");
  world.command({ type: "mode", series: "manga", mode: "auto" });
  for (let i = 1; i <= 14; i++) world.post(`C-${100 + i}`, { number: i, width: 1086, height: 1448 });
  world.tick();
  const metricool = world.status.jobs.filter(job => job.route === "metricool"), held = world.status.jobs.filter(job => job.state === "held");
  check("TikTok用の8本を残し、漫画は12本で止まる", metricool.length === 12 && held.length === 2, `予約 ${metricool.length} / 保留 ${held.length}`);
  check("止まった理由と次の手が分かる", held[0].reasons.some(reason => reason.includes("無料枠")) && held[0].reasons.some(reason => reason.includes("4:5")), held[0].reasons.join(" / "));
  check("番号順に、毎朝1本ずつ並ぶ", metricool.every((job, i) => job.at === `2027-01-${String(i + 1).padStart(2, "0")}T07:00:00+09:00`));
  world.command({ type: "quota", month: "2027-01", count: 20 }); world.post("C-200", { number: 200 }); world.tick();
  check("Plannerで使った分を記録すると、それ以上は使わない", world.job("C-200", "instagram")!.state === "held");
}

section("Metricool経由(A04への依頼と結果)");
{
  const world = live("tiktok");
  world.command({ type: "mode", series: "short", mode: "auto" });
  world.post("V-1", { series: "short", mime: "video/mp4", width: 720, height: 1280, targets: { tiktok: {} } });
  world.post("V-2", { series: "short", mime: "video/mp4", width: 720, height: 1280, targets: { tiktok: {} } });
  world.tick();
  check("依頼書を1通ずつ置き、結果を待つ", world.status.jobs.every(job => job.state === "handoff"));
  let request: any;
  world.relay(value => { request ??= value; return { apiState: "SCHEDULED", postId: value.postId === "V-1" ? "mc-1" : "mc-2" }; });
  check("依頼書に必要な事実がそろっている", request.media.sha256 === sha("素材 V-1") && request.post.publishAt.endsWith("+09:00") && request.approval.fingerprint && request.destination.account === "bridgeradio2000");
  world.tick();
  check("結果を受け取ると予約済みになる", world.status.jobs.every(job => job.state === "scheduled"));
  const bad = (patch: Record<string, unknown>) => world.put(world.id("RECEIPTS"), `bad-${JSON.stringify(patch).length}-${world.files.size}.json`, "application/json", JSON.stringify({ schema: "bridge-radio.engine.receipt.v1",
    requestId: request.requestId, idempotencyKey: request.idempotencyKey, network: "tiktok", sha256: request.media.sha256, observedAt: new Date(world.now).toISOString(), provider: { apiState: "PUBLISHED", postId: "mc-1" }, ...patch }));
  bad({ sha256: "0".repeat(64) }); bad({ requestId: "other" }); bad({ provider: { apiState: "PUBLISHED", postId: "mc-9" } });
  world.tick();
  check("素材・依頼・予約IDが食い違う結果は反映しない", world.status.jobs.every(job => job.state === "scheduled") && world.status.attention.filter(line => line.startsWith("結果")).length === 3);
  bad({ metrics: { views: 321, likes: 9 }, provider: { apiState: "PUBLISHED", postId: "mc-1", url: "https://www.tiktok.com/@x/video/1" } }); world.tick();
  check("公開の結果と再生数が入る", world.job("V-1", "tiktok")!.state === "published" && world.job("V-1", "tiktok")!.metrics!.views === 321);
  check("指標をSTUDIOの経営分析がそのまま読める", world.status.analytics.length === 2 && world.status.analytics.every(row => validate(row)), world.status.analytics.length);
  world.post("V-3", { series: "short", mime: "video/mp4", width: 720, height: 1280, targets: { tiktok: {} } }); world.tick();
  world.until("2027-01-01T12:00:00+09:00", 60);
  check("結果が届かないまま時刻を過ぎたら、結果不明にして再送しない", world.job("V-3", "tiktok")!.state === "unknown");
  const before = [...world.files.values()].filter(file => file.name.includes("request-")).length;
  world.command({ type: "retry", jobId: world.job("V-3", "tiktok")!.id }); world.tick();
  check("結果不明のままでは、やり直しも受け付けない", world.job("V-3", "tiktok")!.state === "unknown" && [...world.files.values()].filter(file => file.name.includes("request-")).length === before);
  world.command({ type: "record", jobId: world.job("V-3", "tiktok")!.id, outcome: "failed", evidence: "Plannerに無いことを確認" }); world.tick();
  world.command({ type: "retry", jobId: world.job("V-3", "tiktok")!.id }); world.tick();
  check("未投稿を確かめて記録すれば、やり直せる", world.job("V-3", "tiktok")!.state === "handoff");
}

section("YouTube公式API");
{
  const start = (fault?: (method: string, url: string) => Fault | undefined) => {
    const world = live("youtube");
    world.command({ type: "mode", series: "short", mode: "auto" });
    world.post("Y-1", { series: "short", mime: "video/mp4", width: 1080, height: 1920, targets: { youtube: {} } });
    if (fault) world.fault = fault;
    return world;
  };
  const upload = (method: string, url: string) => method === "PUT" && url.includes("upload_id=");
  let world = start();
  world.until("2026-12-28T17:00:00+09:00"); world.settleYouTube(); world.tick();
  check("予約して、時刻どおりに公開される", world.posts.length === 1 && world.posts[0].at === Date.parse("2026-12-28T16:00:00+09:00") && world.job("Y-1", "youtube")!.state === "published", world.job("Y-1", "youtube")!.url);
  check("動画は一般公開の予約・子ども向けでない設定で送る", (() => { const video = [...world.youtube.sessions.values()][0].body; return video.status.privacyStatus === "private" && video.status.publishAt === "2026-12-28T07:00:00.000Z" && video.status.selfDeclaredMadeForKids === false; })());
  world.until("2026-12-29T17:00:00+09:00", 60);
  check("再生数を取り込む", world.job("Y-1", "youtube")!.metrics?.views === 120);
  for (const [name, kind] of [["応答だけ失われた", "after"], ["送信直後に打ち切られた", "kill-after"], ["届く前に切れた", "before"], ["送る前に打ち切られた", "kill-before"], ["サーバーが503を返した", 503]] as [string, Fault][]) {
    let hit = 0;
    world = start((method, url) => upload(method, url) && !hit++ ? kind : undefined);
    world.until("2026-12-28T17:00:00+09:00"); world.settleYouTube(); world.tick();
    check(`${name}とき、1本だけ公開される`, world.posts.length === 1 && world.youtube.videos.size === 1 && world.job("Y-1", "youtube")!.state === "published", `動画 ${world.youtube.videos.size}本`);
  }
  world = start(); world.tick();
  world.command({ type: "pause", withdraw: true, reason: "試験" }); world.tick(); world.settleYouTube(); world.now += 86_400_000; world.settleYouTube();
  check("緊急停止で予約を取り下げると、時刻が来ても公開されない", world.posts.length === 0 && world.job("Y-1", "youtube")!.state === "cancelled");
  world = start((method, url) => method === "POST" && url.includes("uploadType=resumable") ? 400 : undefined); world.tick();
  check("内容を断られたら、繰り返さず失敗にする", world.job("Y-1", "youtube")!.state === "failed" && [...world.youtube.sessions].length === 0, world.job("Y-1", "youtube")!.reasons[0]);
}

section("Instagram・Threads公式API");
{
  const start = (options: Record<string, unknown> = {}, fault?: (method: string, url: string) => Fault | undefined) => {
    const world = live("instagram,threads", { routes: { instagram: ["meta"], tiktok: [], youtube: [], x: [], threads: ["meta"] }, allowPublicCopy: true, ...options });
    world.command({ type: "mode", series: "manga", mode: "auto" });
    if (fault) world.fault = fault;
    return world;
  };
  let world = start();
  world.post("M-1", { number: 1 }); world.post("M-2", { number: 2, width: 1086, height: 1448 }); world.post("T-1", { series: "manga", number: 3, targets: { threads: {} } });
  world.until("2026-12-28T07:30:00+09:00");
  const job = world.job("M-1", "instagram")!;
  check("朝7時から10分以内に公開される", job.state === "published" && world.posts[0].at - Date.parse("2026-12-28T07:00:00+09:00") <= 600_000, new Date(world.posts[0]?.at + 32_400_000).toISOString().slice(11, 16));
  check("PNGはJPEGに直して渡す", [...world.containers.values()].every(entry => entry.fields.image_url));
  check("3:4の漫画は、送らずに理由を示す", world.job("M-2", "instagram")!.state === "held", world.job("M-2", "instagram")!.reasons.join(" "));
  check("一時公開した複製は、公開後に消える", ![...world.files.values()].some(file => file.public));
  check("元の素材の共有設定は変わらない", [...world.files.values()].filter(file => file.name.startsWith("M-")).every(file => !file.public && !file.trashed));
  check("Threadsにも公開される", world.posts.some(post => post.network === "threads"));
  const publish = (method: string, url: string) => method === "POST" && /_publish$/.test(url), create = (method: string, url: string) => method === "POST" && /\/media$/.test(url);
  for (const [name, at, kind] of [["公開の応答だけ失われた", publish, "after"], ["公開の直後に打ち切られた", publish, "kill-after"], ["公開が届かなかった", publish, "before"], ["公開で503が返った", publish, 503], ["準備の途中で打ち切られた", create, "kill-after"], ["準備で500が返った", create, 500]] as [string, typeof publish, Fault][]) {
    let hit = 0;
    world = start({}, (method, url) => at(method, url) && !hit++ ? kind : undefined);
    world.post("M-1", { number: 1 }); world.until("2026-12-28T09:00:00+09:00");
    check(`${name}とき、1回だけ公開される`, world.posts.length === 1 && world.job("M-1", "instagram")!.state === "published" && !!world.job("M-1", "instagram")!.externalId && ![...world.files.values()].some(file => file.public));
  }
  world = start(); world.post("M-1", { number: 1 }); world.until("2026-12-28T06:50:00+09:00");
  world.put(world.id("COMMANDS"), "STOP", "text/plain", "");
  world.until("2026-12-28T12:00:00+09:00");
  check("STOPファイルを置くだけで、準備済みの投稿も公開されない", world.posts.length === 0 && world.status.attention[0].includes("緊急停止"), world.status.attention[0]);
  world.files.delete([...world.files.values()].find(file => file.name === "STOP")!.id); world.until("2026-12-29T07:30:00+09:00");
  check("再開後、遅れた分は黙って出さず次の朝7時に回す", world.posts.length === 1 && world.posts[0].at >= Date.parse("2026-12-29T07:00:00+09:00"));
  world = start({ allowPublicCopy: false }); world.post("M-1", { number: 1 }); world.tick();
  check("一時公開の許可がなければ、公式APIは使わない", world.job("M-1", "instagram")!.state === "held" && world.containers.size === 0);
  world = start({}, (method, url) => create(method, url) ? 401 : undefined); world.post("M-1", { number: 1 }); world.until("2026-12-28T07:30:00+09:00");
  check("認証切れは繰り返さず知らせる", world.job("M-1", "instagram")!.state === "failed" && world.status.attention.some(line => line.includes("失敗")));
}

section("素材・台帳・操作の保護");
{
  let world = live("youtube"); world.command({ type: "mode", series: "short", mode: "auto" });
  world.post("P-1", { series: "short", mime: "video/mp4", width: 720, height: 1280, targets: { youtube: {} } });
  let swapped = false;
  world.fault = (method, url) => { const file = [...world.files.values()].find(entry => entry.name === "P-1.mp4"); if (!swapped && file && url.includes(`${file.id}?alt=media`)) { swapped = true; file.data = Buffer.from("すり替え"); } return undefined; };
  world.tick();
  check("検査の後で素材がすり替わったら送らない", swapped && world.posts.length === 0 && world.youtube.sessions.size === 0 && world.job("P-1", "youtube")!.state === "failed", world.job("P-1", "youtube")!.reasons[0]);

  const ready = () => { const w = live("youtube"); w.command({ type: "mode", series: "short", mode: "auto" }); w.post("P-1", { series: "short", mime: "video/mp4", width: 720, height: 1280, targets: { youtube: {} } }); return w; };
  world = ready(); world.files.delete(world.id("LEDGER_LIVE")); world.tick();
  check("台帳が消えたら、空から始めずに止まる", world.youtube.sessions.size === 0 && !!world.lastError, world.lastError);
  world = ready(); world.files.get(world.id("LEDGER_LIVE"))!.data = Buffer.from("{壊れた"); world.tick();
  check("台帳が壊れていたら送らない", world.youtube.sessions.size === 0 && !!world.lastError);
  world = ready(); world.props.set("ENGINE_ID", "another"); world.tick();
  check("同じ台帳を別のエンジンが使おうとしたら止まる", world.youtube.sessions.size === 0 && world.lastError.includes("別のエンジン"));
  world = ready();
  let raced = false;
  world.fault = (method, url) => { if (!raced && method === "GET" && url.includes(world.id("INTAKE"))) { raced = true; world.files.get(world.id("LEDGER_LIVE"))!.rev++; } return undefined; };
  world.tick();
  check("処理中に台帳が書き換わったら、送らずに中断する", raced && world.youtube.sessions.size === 0 && world.lastError.includes("書き換え"));
  world = ready(); world.locked = true; const skipped = world.run("tick");
  check("同時に2つ動かない", skipped.includes("見送り"));

  world = new World(); world.post("Q-1"); world.tick();
  const target = world.job("Q-1", "instagram")!;
  world.command({ type: "approve", jobId: target.id, fingerprint: target.fingerprint }, {}, { owner: "someone@example.test" });
  world.command({ type: "approve", jobId: target.id, fingerprint: target.fingerprint }, { env: "live" });
  world.command({ type: "approve", jobId: target.id, fingerprint: target.fingerprint }, { issuedAt: "2026-12-20T00:00:00Z" });
  world.tick();
  check("他人・別環境・期限切れの承認は効かない", world.job("Q-1", "instagram")!.state === "approval" && world.status.attention.filter(line => line.startsWith("操作")).length === 3);
  world.command({ type: "claim", network: "instagram", sha256: target.sha256!, at: "2026-12-29T10:00", note: "STUDIOから手動" }); world.tick();
  check("STUDIOで手渡した素材は、エンジンから出さない", world.job("Q-1", "instagram")!.state === "held");
  world.post("Q-2"); world.tick(); world.command({ type: "cancel", jobId: world.job("Q-2", "instagram")!.id }); world.tick(); world.tick();
  check("取り消した投稿は、素材が残っていても復活しない", world.job("Q-2", "instagram")!.state === "cancelled");
  world.post("Q-3", { data: "素材 Q-1x" }); world.post("Q-4", { data: "素材 Q-1x" }); world.tick();
  check("同じ素材を別のIDで置いても、1件しか登録しない", !!world.job("Q-3", "instagram") !== !!world.job("Q-4", "instagram"));
  world.props.set("ALERTS", "on"); world.tick(); const count = world.mails.length; world.tick(); world.tick();
  check("同じ内容のお知らせを繰り返さない", world.mails.length === count);
  check("緊急停止は定期実行も外す", (() => { world.run("startSchedule"); const on = world.triggers.length; world.run("emergencyStop"); world.tick(); return on === 1 && world.triggers.length === 0 && !!world.status.paused; })());
}

section("長く使っても重くならない");
{
  const world = new World();
  world.props.set("POSTING_FOLDER", SHORTS);
  for (let i = 0; i < 100; i++) world.delivery(`S${i}`, SHORTS);
  for (let i = 0; i < 40; i++) world.post(`C-${i}`, { number: i });
  world.tick();
  const before = world.requests.length;
  world.tick();
  const each = world.requests.length - before;
  check("納品100本と漫画40本が溜まっていても、1回の通信は30回以内", each <= 30, `${each}回 → 1日${each * 144}回(無料枠2万回)`);
  world.files.get(world.id("CACHE"))!.data = Buffer.from("壊れた控え"); world.tick();
  check("控えが壊れても読み直して続ける", !world.lastError && world.status.jobs.length > 300);
  world.until(new Date(world.now + 8 * 86_400_000).toISOString(), 720);
  check("台帳の控えは7日分で頭打ち", [...world.files.values()].filter(file => file.name.startsWith("控え-")).length === 7);
}

section("STUDIO との二重投稿防止");
{
  const cache = (env: "sim" | "live", state: "ready" | "failed" | "published") => ({ env, generatedAt: "", commands: "c", jobs: [{ network: "instagram" as const, sha256: "a", state, at: "" }] });
  check("本番のエンジンが持つ素材は、STUDIOから手渡せない", engineHolds(cache("live", "ready"), "instagram", "a") && engineHolds(cache("live", "published"), "instagram", "a"));
  check("別の投稿先・失敗済み・模擬の記録では止めない", !engineHolds(cache("live", "ready"), "tiktok", "a") && !engineHolds(cache("live", "failed"), "instagram", "a") && !engineHolds(cache("sim", "ready"), "instagram", "a"));
}

section("文面と形式");
{
  check("Xは日本語を2と数え、URLは23", xLength("あいう https://example.com/very/long/path") === 3 * 2 + 1 + 23 && xLength("a".repeat(280)) === 280);
  check("Threadsは絵文字をバイト数で数える", threadsLength("あ🎧") === 5);
  const long = { title: "短い題名", text: "あ".repeat(200), hashtags: ["#a"], visibility: "public" as const };
  check("Xに入らない文は途中で切らず、題名に差し替える", postText(composeCopy("x", long)) === "短い題名\n\n#a");
  check("ほかの媒体の文面は変えない", composeCopy("instagram", long) === long);
  const base = { schema: "bridge-radio.post.v1", postId: "ok-1", series: "image", title: "t", text: "", hashtags: [], media: { filename: "a.png", sha256: "a".repeat(64), mimeType: "image/png" }, targets: { x: {} } };
  check("正しい指示書は通る", !!parsePost(base));
  const wrong = [{ postId: "a b" }, { series: "video" }, { targets: {} }, { targets: { mixi: {} } }, { media: { ...base.media, sha256: "x" } }, { media: null }, { targets: { x: { at: "明日" } } }, { hashtags: "#a" }];
  check("形の違う指示書は、直さずに断る", wrong.every(patch => throws(() => parsePost({ ...base, ...patch }))), `${wrong.length}通り`);
  check("形の違う操作は断る", [{}, { type: "approve", jobId: "a", fingerprint: "x" }, { type: "mode", series: "manga", mode: "fast" }, { type: "delete" }].every(patch => throws(() => parseCommand({ schema: "bridge-radio.engine.command.v1", id: "a", env: "sim", issuedAt: "2026-12-28T00:00:00Z", ...patch }))));
}

section("壊しながら動かす(通信断・打ち切り・503を無作為に混ぜる)");
{
  const runs = Number(process.env.FUZZ ?? 100);
  let posts = 0, doubled = 0, lost = 0, waiting = 0, faults = 0;
  for (let seed = 1; seed <= runs; seed++) {
    let state = seed * 2654435761 >>> 0;
    const random = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296; };
    const world = live("instagram,threads,youtube", { routes: { instagram: ["meta"], tiktok: [], youtube: ["youtube"], x: [], threads: ["meta"] }, allowPublicCopy: true });
    for (const series of ["manga", "short"] as const) world.command({ type: "mode", series, mode: "auto" });
    for (let i = 1; i <= 2; i++) { world.post(`F-${i}`, { number: i, targets: { instagram: {}, threads: {} } }); world.post(`W-${i}`, { series: "short", mime: "video/mp4", width: 720, height: 1280, targets: { youtube: {} } }); }
    world.tick();
    // 二重投稿が起きうるのは媒体との通信なので、そこを重点的に壊す(4回に1回)。
    world.fault = (_method, url) => { if (random() > (url.includes("/drive/v3/") ? 0.02 : 0.25)) return undefined; faults++; return (["before", "after", "kill-before", "kill-after", 503, 500] as Fault[])[Math.floor(random() * 6)]; };
    world.until("2026-12-30T00:00:00+09:00", 20);
    world.fault = () => undefined;
    world.until("2026-12-31T20:00:00+09:00", 60); world.settleYouTube(); world.tick();
    posts += world.posts.length;
    doubled += duplicates(world);
    // 台帳が「公開済み」と言うものは本当に出ていて、出ていないものは必ず人の目に触れる。
    for (const job of world.status.jobs) {
      const out = world.posts.some(post => post.network === job.network && post.sha === job.sha256);
      if (job.state === "published" && !out) lost++;
      if (out && ["held", "approval", "ready", "failed", "cancelled"].includes(job.state)) lost++;
      if (job.state !== "published") waiting++;
    }
  }
  check(`${runs}通りの障害で、二重投稿が0件`, doubled === 0, `公開 ${posts}件 / 混ぜた障害 ${faults}回`);
  check("台帳と実際の公開が食い違わない", lost === 0, `食い違い ${lost}件`);
  check("残りは勝手に再送せず、人の確認に回す", waiting / (posts + waiting) < 0.35, `人の確認が要るもの ${waiting}/${runs * 6}件`);
}

console.log(failures ? `\n❌ ${failures} 件失敗(${passed}件通過)\n` : `\n✅ ALL OK (${passed}項目)\n`);
process.exit(failures ? 1 : 0);
