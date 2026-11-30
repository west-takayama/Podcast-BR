import { useEffect, useRef, useState } from "react";
import type { ProductionAsset } from "../../core/productionAsset";
import { validateAudioOutput } from "../../core/productionAsset";
import { parseAudioEntry } from "./entry";

const KEY = "studio-alpha-audio-entry";

export default function AudioPanel({ original, edited, onImport, onCreate, bgm, onBgmChange }: {
  original?: ProductionAsset;
  edited?: ProductionAsset;
  onImport: (file: File) => void;
  onCreate: () => void;
  bgm: boolean;
  onBgmChange: (value: boolean) => void;
}) {
  const [address, setAddress] = useState(() => {
    try { return localStorage.getItem(KEY) ?? ""; } catch { return ""; }
  });
  const [entry, setEntry] = useState(() => parseAudioEntry(address, location.origin));
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [exports, setExports] = useState<{ dry?: string; wet?: string }>({});
  const urls = useRef<string[]>([]);
  const job = useRef<AbortController>();
  useEffect(() => {
    setExports({});
    return () => {
      job.current?.abort();
      urls.current.forEach(url => URL.revokeObjectURL(url));
      urls.current = [];
    };
  }, [edited?.id]);

  const exportAudio = async () => {
    if (!edited || job.current) return;
    const mode = bgm ? "wet" : "dry";
    if (exports[mode]) return;
    const controller = new AbortController();
    job.current = controller;
    setBusy(true);
    setMessage("本編MP3を書き出しています。");
    try {
      const { renderEpisodeMp3 } = await import("./episodeMp3");
      const body = await renderEpisodeMp3(edited.file, bgm, controller.signal);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(body);
      urls.current.push(url);
      setExports(value => ({ ...value, [mode]: url }));
      setMessage("書き出しが完了しました。");
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "書き出せませんでした。");
      else setMessage("書き出しを中断しました。");
    } finally {
      job.current = undefined;
      setBusy(false);
    }
  };
  return <section className="card">
    <h2>AUDIO 音声制作</h2>
    <p>OP・タイトルコール・導入・EDの編集とMP3・WAVの出力は、認証付きAUDIOで行います。</p>
    <label>非公開AUDIOのURL
      <input type="text" inputMode="url" autoCapitalize="none" spellCheck={false} value={address} onChange={event => setAddress(event.target.value)} />
    </label>
    <button type="button" onClick={() => {
      const next = parseAudioEntry(address, location.origin);
      if (address.trim() && !next) { setMessage("認証情報やクエリを含まない、別オリジンのHTTPS URLを入力してください。"); return; }
      setEntry(next);
      try {
        if (next) localStorage.setItem(KEY, next);
        else localStorage.removeItem(KEY);
        setMessage(next ? "この端末に入力先を保存しました。" : "接続先を消去しました。");
      } catch { setMessage("このページ内で接続先を利用できます。端末には保存できませんでした。"); }
    }}>接続先を保存</button>
    {entry && <p><a href={entry} target="_blank" rel="noopener noreferrer">認証付きAUDIOを開く</a></p>}
    {import.meta.env.MODE === "private" ? <label>完成した本編（MP3・WAV）を取り込む
      <input type="file" accept=".mp3,.wav,audio/mpeg,audio/wav" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (!file) return;
        if (!validateAudioOutput(file)) { setMessage("空でないMP3またはWAVを選んでください。"); return; }
        onImport(file);
        setMessage("本編を取り込みました。");
      }} />
    </label> : <p>完成音声の取り込みは認証付きの統合環境で行います。</p>}
    {(original || edited) && <div>
      {original && <p>分析・ショート用の原音 {original.file.name}</p>}
      {edited && <p>取り込み済みの編集済み本編 {edited.file.name}</p>}
      <button type="button" onClick={onCreate}>制作画面で確認する</button>
    </div>}
    {edited && <fieldset>
      <legend>本編MP3の書き出し・聴き比べ</legend>
      <label className="check"><input type="checkbox" checked={bgm} disabled={busy}
        onChange={event => onBgmChange(event.target.checked)} />本編に微音BGMを入れる（試験）</label>
      <button type="button" disabled={busy || !!exports[bgm ? "wet" : "dry"]} onClick={() => void exportAudio()}>本編MP3を書き出す</button>
      {busy && <button type="button" onClick={() => job.current?.abort()}>中断</button>}
      {(["dry", "wet"] as const).map(mode => exports[mode] && <div key={mode}>
        <p>BGM{mode === "wet" ? "あり" : "なし"}</p>
        <audio controls preload="metadata" src={exports[mode]} />
        <a href={exports[mode]} download={`${edited.file.name.replace(/\.[^.]+$/, "")}-${mode === "wet" ? "bgm" : "original"}.mp3`}>MP3を保存</a>
      </div>)}
    </fieldset>}
    {message && <p role="status">{message}</p>}
  </section>;
}
