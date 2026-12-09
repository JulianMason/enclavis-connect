import { useEffect, useState } from "react";

import { commandLine, hostOf, type AgentImportItemV1, type AgentImportPreviewV1, type AgentImportResultV1 } from "../../../../packages/connect/src/contracts/agent-imports";
import { Checkbox } from "../ui/Checkbox";
import { WarnNote } from "../ui/Note";
import { useOnce } from "../ui/use-once";
import { plain } from "./plain";
import { onAnsweredAgain } from "./transport";
import type { ControlTransport } from "./types";
import { KEYCHAIN, MAC, THIS_MAC } from "../data/platform";

const where = (item: AgentImportItemV1): string => {
  if (item.kind === "skill") return "Skill";
  if (item.kind === "plugin") return "Plugin";
  if (item.kind === "model") return item.askFirst ? `Key found: ${item.settingNames.join(", ")}` : `Models at ${hostOf(item.url) ?? THIS_MAC}${item.models?.length ? `: ${item.models.join(", ")}` : ""}`;
  if (item.transport === "http" && item.url) { try { return `Tool server at ${new URL(item.url).host}`; } catch { return "Tool server on the web"; } }
  return `Runs ${commandLine(item)}`;
};

/** What the owner's agents already use, chosen with one confirm. Agent files stay as they are. */
export function AgentImport({ transport, refresh, onDone }: { transport: ControlTransport; refresh: () => Promise<void>; onDone: () => void }) {
  const [preview, setPreview] = useState<AgentImportPreviewV1 | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const { working, once } = useOnce();
  const busy = loading || working;

  const load = async () => {
    setLoading(true);
    try {
      const value = await transport.action<AgentImportPreviewV1>({ schema: "connect.control.v1", actionId: "agents.import_preview", operation: "query", input: {} });
      setPreview(value);
      setChosen(new Set(value.items.filter((item) => item.status === "new" && !item.askFirst && item.heldBack === undefined).map((item) => item.itemId)));
    } catch (error) { setMessage(error instanceof Error ? error.message : "Connect could not read your harnesses' settings. Close this and open Import again. If it happens again, restart Connect."); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, [transport]);
  useEffect(() => onAnsweredAgain(load), [transport]);

  const confirm = async () => {
    setMessage(null);
    try {
      const result = await transport.action<AgentImportResultV1>({ schema: "connect.control.v1", actionId: "agents.import", operation: "commit", input: { itemIds: [...chosen] } });
      await refresh();
      if (result.failed.length === 0) { onDone(); return; }
      const skill = (itemId: string) => preview?.items.find((item) => item.itemId === itemId)?.kind === "skill";
      const why = (itemId: string, reason: string) => reason === "conflict" && skill(itemId) ? "Attach a harness that can use skills, then import it again." : plain(reason);
      setMessage([`Imported ${result.imported.length}.`, ...result.failed.map((item) => `${item.label} was not imported. ${why(item.itemId, item.reason)}`)].join(" "));
      await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Connect did not answer, so it may not have imported these. Close this and open Import again to see what came in."); }
  };

  const toggle = (itemId: string, on: boolean) => setChosen((current) => { const next = new Set(current); if (on) next.add(itemId); else next.delete(itemId); return next; });

  return <div className="panel" aria-label="Import from harnesses">
    <div className="body-top"><h3>Import from harnesses</h3></div>
    {message ? <WarnNote>{message}</WarnNote> : null}
    <section className="scroll">
      <p className="imports-lead">Connect found these in your harnesses’ settings. Choose what to bring in. Your harnesses’ own files are not changed, and any keys move into {MAC ? "your Mac’s keychain" : KEYCHAIN}.</p>
      {preview === null ? loading ? <p className="imports-lead">Looking at your harnesses…</p> : null
        : preview.items.length === 0 ? <p className="imports-lead">Your harnesses have nothing Connect can import yet.</p>
          : <ul className="rows imports">{preview.items.map((item) => {
            const detail = item.status === "unsupported" && item.reason ? item.reason : `${where(item)}${item.kind !== "model" && item.settingNames.length ? ` · Uses ${item.settingNames.length === 1 ? "1 setting" : `${item.settingNames.length} settings`}` : ""}${item.note ? ` · ${item.note}` : ""}`;
            const agents = item.agents.join(", ");
            return <li key={item.itemId} className={item.status === "new" ? undefined : "shut"}><label>
              <Checkbox checked={chosen.has(item.itemId)} disabled={item.status !== "new" || busy} onCheckedChange={(checked) => toggle(item.itemId, checked === true)} />
              <span className="what"><h4 title={item.label}>{item.label}</h4><span className="note" title={detail}>{detail}</span></span>
              <span className="note used-by" title={agents}>{agents}</span>
              <span className={item.status === "new" ? "state" : item.status === "imported" ? "state idle" : "state off"}>{item.status === "new" ? "New" : item.status === "imported" ? "In Connect" : "Not supported"}</span>
            </label></li>;
          })}</ul>}
      {preview?.notCovered.map((item) => <p key={item.agent} className="imports-lead">{item.agent}: {item.reason}</p>)}
      <div className="note-acts"><button className="cta" type="button" disabled={busy || chosen.size === 0} onClick={() => once(confirm)}>{chosen.size ? `Import ${chosen.size}` : "Import"}</button><button className="pill" type="button" disabled={busy} onClick={onDone}>Cancel</button></div>
    </section>
  </div>;
}
