import { BudgetNotice } from "./modules/budget/BudgetNotice";
import { restoreProductionSession, saveProductionSource, selectOriginal, type ProductionSession } from "./core/productionSession";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { loadSettings, saveSettings, type Settings } from "./lib/settings";
import { clearPending, formatDate, formatDuration, listEpisodes, loadPending, updateEpisode, type PendingConversion } from "./lib/history";
import { applyAccent } from "./lib/theme";
// 設定は、キーを入れていない人が**最初に見る画面**。ここだけは遅延させない。
import SettingsPanel from "./components/SettingsPanel";
import DriveSettings from "./components/DriveSettings";
import { DriveConnectionProvider } from "./components/DriveConnection";
// 最初の画面でいつも使う。分けて読むと、本体を待ってから取りに行くぶん遅くなる
import ShortsPanel from "./components/ShortsPanel";

// 画面ごとに分けて、開いたときに読む。起動時に全部読むと、解析のぶん最初の描画が遅れる。
const HistoryPanel = lazy(() => import("./components/HistoryPanel"));

const tabs = { create: "作成", shorts: "ショート", history: "履歴", settings: "設定" } as const;
type Tab = keyof typeof tabs;

export default function App() {
  const [production, setProduction] = useState<ProductionSession>();
  const productionRef = useRef<ProductionSession>();
  const [productionError, setProductionError] = useState("");
  const sourceWrites = useRef(Promise.resolve());
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [tab, setTab] = useState<Tab>(() => (loadSettings().apiKey ? "create" : "settings"));
  const [returnTab, setReturnTab] = useState<Tab>("create");
  const [openedFromDrive, setOpenedFromDrive] = useState(false);
  // 設定を開いた時点で決める。入力の途中で並びが変わると、打っている欄が消えてしまう
  const [needsKey, setNeedsKey] = useState(() => !loadSettings().apiKey);
  // 一度開いた画面は残す。画面を切り替えても、変換や書き出しを止めない。
  const [visited, setVisited] = useState<Partial<Record<Tab, true>>>({});
  const [previousTitles, setPreviousTitles] = useState<string[]>([]);
  // 出演者は回ごとに変わるので、設定ではなく前回の値を初期値にする
  const [cast, setCast] = useState(() => loadSettings().lastCast ?? "");
  const [pending, setPending] = useState<PendingConversion | null>(null);
  // 新しい版が届いたときに押してもらう。勝手に切り替えると処理中の回が壊れる
  const [applyUpdate, setApplyUpdate] = useState<(() => void) | null>(null);

  useEffect(() => {
    let active = true;
    void restoreProductionSession().then(saved => {
      if (active && !productionRef.current && saved) { productionRef.current = saved; setProduction(saved); }
    }).catch(() => { if (active) setProductionError("端末に保存した制作を読み出せませんでした。"); });
    void loadPending().then(found => { if (active) setPending(found); }, () => {});
    return () => { active = false; };
  }, []);
  useEffect(() => saveSettings(settings), [settings]);
  useEffect(() => applyAccent(settings.accentColor), [settings.accentColor]);
  useEffect(() => {
    setVisited(previous => previous[tab] ? previous : { ...previous, [tab]: true });
    // 切り口の重複を避けるため、直近の回のタイトルを渡す
    if (tab === "create") void listEpisodes().then(rows => setPreviousTitles(rows.map(row => row.chosenTitle || row.meta.titles[0]).filter(Boolean).slice(0, 8)), () => {});
  }, [tab]);
  useEffect(() => {
    const onUpdate = (event: Event) => setApplyUpdate(() => (event as CustomEvent<() => void>).detail);
    window.addEventListener("sw-update", onUpdate);
    return () => window.removeEventListener("sw-update", onUpdate);
  }, []);

  const chooseSource = (file: File) => {
    const next = selectOriginal(productionRef.current, file);
    if (next !== productionRef.current) {
      productionRef.current = next;
      setProduction(next);
      setProductionError("");
      // 空きが減ったときに、ブラウザーが制作の途中を消さないよう頼む。断られても動作は変わらない
      void navigator.storage?.persist?.().catch(() => {});
      sourceWrites.current = sourceWrites.current.then(() => saveProductionSource(next, "original")).catch(() => {
        setProductionError("素材を端末に保存できませんでした。この画面が開いている間は制作を続けられます。");
      });
    }
    return { session: next, saved: sourceWrites.current };
  };
  /** 旧版で文章づくりの前に止まっていた回を、いまの制作に引き継ぐ。端末に保存できてから、旧い控えを消す。 */
  const adoptPending = () => {
    if (!pending) return;
    const saved = chooseSource(new File([pending.mp3], pending.fileName, { type: pending.mp3.type }));
    if (pending.cast) changeCast(pending.cast);
    setPending(null);
    void saved.saved.then(clearPending).catch(() => {});
  };
  const changeCast = (next: string) => { setCast(next); setSettings(previous => ({ ...previous, lastCast: next })); };
  const changeModel = (model: string) => setSettings(previous => ({ ...previous, model }));
  const openSettings = (fromDrive = false) => {
    if (tab !== "settings") setReturnTab(tab);
    setOpenedFromDrive(fromDrive);
    if (tab !== "settings") setNeedsKey(!settings.apiKey && !fromDrive);
    setTab("settings");
  };
  const producing = tab === "create" || tab === "shorts";

  return (
    <DriveConnectionProvider openSettings={() => openSettings(true)}>
      <header>
        <h1>🎙️ AI STUDIO</h1>
        <nav className="tabs">
          {(Object.keys(tabs) as Tab[]).map(name => <button key={name} type="button" className={tab === name ? "active" : ""} aria-current={tab === name ? "page" : undefined}
            onClick={() => name === "settings" ? openSettings() : setTab(name)}>{tabs[name]}</button>)}
        </nav>
      </header>
      <BudgetNotice open={() => openSettings()} />
      {applyUpdate && <div className="update">
        🎉 新しい版があります
        <button type="button" className="primary" onClick={() => { setApplyUpdate(null); applyUpdate(); }}>更新する</button>
        <span className="muted">変換や書き出しの途中なら、終わってから押してください。</span>
      </div>}
      {producing && productionError && <p role="status">{productionError}</p>}
      {tab === "create" && pending && <section className="card">
        <h2>途中で止まった回</h2>
        <p>{pending.fileName}<span className="muted"> ・ {formatDuration(pending.durationSec)} ・ {formatDate(pending.createdAt)}</span></p>
        <div className="row-buttons">
          <button type="button" className="primary" onClick={adoptPending}>この素材で続ける</button>
          <button type="button" onClick={() => { if (window.confirm("この回の音声の控えを端末から消します。")) { setPending(null); void clearPending().catch(() => {}); } }}>破棄</button>
        </div>
      </section>}

      <Suspense fallback={<div className="card muted">読み込み中…</div>}>
        {tab === "settings" && <>
          {/* キーが無いうちは何も作れない。先にキーを入れてもらう */}
          {needsKey && <SettingsPanel checkModels settings={settings} onChange={setSettings} onClose={() => setTab(returnTab)} />}
          <DriveSettings focusHeading={openedFromDrive} />
          {!needsKey && <SettingsPanel checkModels={!openedFromDrive} settings={settings} onChange={setSettings} onClose={() => setTab(returnTab)} />}
        </>}
        {(producing || visited.create || visited.shorts) && <div hidden={!producing}>
          <ShortsPanel view={tab === "shorts" ? "shorts" : "create"} onView={setTab} production={production} onProductionFile={chooseSource}
            settings={settings} previousTitles={previousTitles} onModelChanged={changeModel} cast={cast} onCastChange={changeCast} />
        </div>}
        {(tab === "history" || visited.history) && <div hidden={tab !== "history"}>
          <HistoryPanel active={tab === "history"} settings={settings} onModelChanged={changeModel}
            onChooseTitle={(id, title) => { void updateEpisode(id, { chosenTitle: title }); }}
            onEditMeta={(id, patch) => { void updateEpisode(id, current => ({ meta: { ...current.meta, ...patch } })); }}
            onCastEdit={(id, next) => { void updateEpisode(id, { cast: next || undefined }); }}
            // 控えから戻した設定を、動いているアプリにも反映する。しないと、次の操作で古い設定に上書きされる
            onSettingsRestored={() => { const restored = loadSettings(); setSettings(restored); setCast(restored.lastCast ?? ""); }} />
        </div>}
      </Suspense>
    </DriveConnectionProvider>
  );
}
