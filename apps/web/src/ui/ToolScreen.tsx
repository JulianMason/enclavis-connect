import { useCallback, useEffect, useState } from "react";

import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import { tauriInvoke } from "../product-control/transport";
import type { BuiltToolControl } from "./BuiltTools";
import { said } from "./ToolParts";

/** The tool's own screen, from its own address on this Mac, inside the sheet or in a window of its own. */
export function ScreenTab({ name, control }: { name: string; control: BuiltToolControl }) {
  const [url, setUrl] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const title = toolWords(name);
  const load = useCallback(async () => { try { setUrl((await control.screen(name)).url); setRefused(null); } catch (error) { setUrl(null); setRefused(said(error)); } }, [control, name]);
  useEffect(() => { void load(); }, [load]);
  const open = async () => {
    if (url === null) return;
    const invoke = tauriInvoke();
    try { if (invoke === undefined) throw new Error("no window"); await invoke("connect_open_screen", { url, title }); }
    catch { window.open(url, "_blank", "noopener"); }
  };
  if (url === null) return <div className="scroll"><p className="a-none">{refused ?? "Opening its screen."}</p></div>;
  return (
    <div className="scroll">
      <p className="a-note">{title}'s own screen. It runs on its own address on this Mac, and can only call this tool and read its data.</p>
      <section className="acct-diff wraps" aria-label="Screen">
        <iframe key={url} title={`${title} screen`} src={url} sandbox="allow-scripts allow-forms allow-same-origin" referrerPolicy="no-referrer" />
      </section>
      <div className="acct-diff note-acts">
        <button type="button" className="pill" onClick={() => void open()}>Open in window</button>
        <button type="button" className="pill" onClick={() => void load()}>Reload</button>
      </div>
      <p className="a-note after">It shows the live version's files in ui. It updates when the tool's data changes.</p>
    </div>
  );
}
