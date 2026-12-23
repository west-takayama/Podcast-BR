import { useState } from "react";

export default function CopyButton({ text, label = "コピー" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  const copy = async () => {
    setFailed(false);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // クリップボード API が使えない環境向けのフォールバック
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        if (!document.execCommand("copy")) { setFailed(true); return; }
      } catch { setFailed(true); return; }
      finally { ta.remove(); }
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button type="button" className={`copy-btn${copied ? " copied" : ""}`} onClick={copy}>
      {copied ? "✓ コピー済み" : failed ? "コピーできませんでした" : label}
    </button>
  );
}
