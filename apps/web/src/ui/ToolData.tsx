import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import type { BuiltToolDataV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import type { BuiltToolControl } from "./BuiltTools";
import { WarnNote } from "./Note";
import { said } from "./ToolParts";

const KEYS = "connect_kv";
const sizeOf = (bytes: number): string => bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toLocaleString("en", { maximumFractionDigits: 1 })} MiB` : `${Math.ceil(bytes / 1024).toLocaleString("en")} KiB`;
const count = (n: number, one: string, many: string): string => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const cut = (text: string): string => text.length > 120 ? `${text.slice(0, 119)}…` : text;

/* One row as the app's row pattern: the first field that is not an id leads, the rest follow. */
const rowWords = (columns: readonly string[], row: readonly (string | null)[]): { lead: string; rest: string } => {
  const lead = columns.findIndex((column, index) => row[index] !== null && column !== "id" && !column.endsWith("_id"));
  const at = lead < 0 ? 0 : lead;
  return { lead: cut(row[at] ?? "Empty"), rest: columns.map((column, index) => index === at || row[index] === null ? "" : `${column} ${cut(row[index]!)}`).filter(Boolean).join(" · ") };
};

/** What the tool keeps in its own store: its size against the Trust limit, its tables, the first rows of one, and Export and Clear. */
export function DataTab({ name, control }: { name: string; control: BuiltToolControl }) {
  const [data, setData] = useState<BuiltToolDataV1 | null>(null);
  const [table, setTable] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const title = toolWords(name);
  const load = useCallback(async () => { try { setData(await control.data(name, table)); setRefused(null); } catch (error) { setRefused(said(error)); } }, [control, name, table]);
  useEffect(() => { void load(); const timer = window.setInterval(() => void load(), 5000); return () => window.clearInterval(timer); }, [load]);
  const change = async (asked: "export" | "clear") => {
    setBusy(true);
    setRefused(null);
    try {
      const done = await control.dataChange(name, asked);
      toast(asked === "export" ? `Saved ${done.file ?? "the export"} in Downloads` : `Cleared the data ${title} kept`);
      setClearing(false);
      setTable(undefined);
      await load();
    } catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  if (data === null) return <div className="scroll">{refused ? <WarnNote role="alert">{refused}</WarnNote> : <p className="a-none">Reading its data.</p>}</div>;
  const shown = data.shown;
  const share = data.limitBytes === 0 ? 0 : Math.min(100, (data.bytes / data.limitBytes) * 100);
  return (
    <div className="scroll">
      {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      <p className="a-note">{data.bytes === 0 ? `${title} keeps no data yet.` : `${title} keeps ${sizeOf(data.bytes)} of ${sizeOf(data.limitBytes)}.`} Its data stays when its code changes, and goes only when you clear it.</p>
      <ul className="meters">
        <li><div className="m-top"><span className="m-name">Kept</span><span className="m-sub">{sizeOf(data.bytes)} of {sizeOf(data.limitBytes)}</span></div><span className="gauge"><span className={share > 90 ? "hot" : undefined} style={{ width: `${Math.max(share, data.bytes > 0 ? 1 : 0)}%` }} /></span></li>
      </ul>
      {data.tables.length === 0 ? <p className="a-none">No tables yet. A run makes them from the tool's migrations, or with catalogue.sql.</p> : (
        <ul className="rows activity">
          {data.tables.map((item) => {
            const on = item.name === shown?.table;
            const keys = item.name === KEYS;
            return (
              <li key={item.name} className="go">
                <button type="button" className="go-btn" aria-pressed={on} onClick={() => setTable(item.name)}>
                  <span className="row-face"><span className="named"><h4>{keys ? "Keys" : item.name}</h4><span className="s">{keys ? `${count(item.rows, "key", "keys")} the tool set with catalogue.kv` : `${count(item.rows, "row", "rows")} · ${item.columns.join(", ")}`}</span></span></span>
                  <span className="end"><span className={`state${on ? "" : " idle"}`}>{on ? "Shown" : keys ? count(item.rows, "key", "keys") : count(item.rows, "row", "rows")}</span></span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {shown ? (
        <section className="acct-diff wraps" aria-label={shown.table}>
          <h4>{shown.table === KEYS ? "Keys" : shown.table}{shown.rows.length < (data.tables.find((item) => item.name === shown.table)?.rows ?? 0) ? ` · first ${shown.rows.length} rows` : ""}</h4>
          {shown.rows.length === 0 ? <p className="k-said">No rows yet.</p> : (
            <ul className="rows activity">
              {shown.rows.map((row, index) => { const words = rowWords(shown.columns, row); return <li key={index}><span className="row-face"><span className="named"><h4>{words.lead}</h4>{words.rest ? <span className="s">{words.rest}</span> : null}</span></span></li>; })}
            </ul>
          )}
        </section>
      ) : null}
      <section className="acct-diff sched-list" aria-label="Manage">
        <h4>Manage</h4>
        {clearing ? (
          <div className="sched-form">
            <WarnNote role="alert">Clear removes every table and key {title} keeps. Its next run starts empty and shapes its data again. You cannot undo this.</WarnNote>
            <div className="note-acts">
              <button type="button" className="cta" disabled={busy} onClick={() => void change("clear")}>{busy ? "Working" : "Clear data"}</button>
              <button type="button" className="pill" disabled={busy} onClick={() => setClearing(false)}>Cancel</button>
            </div>
          </div>
        ) : (
          <div className="note-acts">
            <button type="button" className="pill" disabled={busy || data.tables.length === 0} onClick={() => void change("export")}>Export</button>
            <button type="button" className="pill" disabled={busy || data.bytes === 0} onClick={() => setClearing(true)}>Clear</button>
          </div>
        )}
      </section>
      <p className="a-note after">{data.migrations.length === 0 ? "" : `Shaped by ${data.migrations.map((item) => item.name.replace(/^migrations\//, "")).join(", ")}. `}Export writes every table to one file in Downloads. The Trust page sets how much a tool may keep.</p>
    </div>
  );
}
