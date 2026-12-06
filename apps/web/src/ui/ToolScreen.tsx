import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import { tauriInvoke } from "../product-control/transport";
import type { BuiltToolControl } from "./BuiltTools";
import { said } from "./ToolParts";
import { THIS_MAC } from "../data/platform";

/* The screen wears the window's appearance: in its address when it opens, then by message when the person changes it. */
const appearance = (): string => document.documentElement.dataset["theme"] || "auto";

/** The tool's own screen, from its own address on this Mac, inside the sheet or in a window of its own. */
export function ScreenTab({ name, control }: { name: string; control: BuiltToolControl }) {
  const [url, setUrl] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const title = toolWords(name);
  const frame = useRef<HTMLIFrameElement>(null);
  const themed = useMemo(() => url === null ? null : `${url}?theme=${appearance()}`, [url]);
  useEffect(() => {
    if (url === null) return;
    const observer = new MutationObserver(() => frame.current?.contentWindow?.postMessage({ connectTheme: appearance() }, new URL(url).origin));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, [url]);
  const load = useCallback(async () => { try { setUrl((await control.screen(name)).url); setRefused(null); } catch (error) { setUrl(null); setRefused(said(error)); } }, [control, name]);
  useEffect(() => { void load(); }, [load]);
  const open = async () => {
    if (themed === null) return;
    const invoke = tauriInvoke();
    try { if (invoke === undefined) throw new Error("no window"); await invoke("connect_open_screen", { url: themed, title }); }
    catch { window.open(themed, "_blank", "noopener"); }
  };
  if (themed === null) return <div className="scroll"><p className="a-none">{refused ?? "Opening its screen."}</p></div>;
  return (
    <div className="scroll">
      <p className="a-note">{title}'s own screen. It runs on its own address on {THIS_MAC}, and can only call this tool and read its data.</p>
      <section className="acct-diff wraps" aria-label="Screen">
        <iframe ref={frame} key={url} title={`${title} screen`} src={themed} sandbox="allow-scripts allow-forms allow-same-origin" referrerPolicy="no-referrer" />
      </section>
      <div className="acct-diff note-acts">
        <button type="button" className="pill" onClick={() => void open()}>Open in window</button>
        <button type="button" className="pill" onClick={() => void load()}>Reload</button>
      </div>
      <p className="a-note after">It shows the live version's files in ui. It updates when the tool's data changes.</p>
    </div>
  );
}
