import { useState } from "react";
import { toast } from "sonner";

import type { MemoryChangeV1, MemoryModeV1, MemoryReadV1 } from "../../../../packages/connect/src/contracts/memory-types";
import { ControlTransportFailure } from "../product-control";
import { Confirm } from "./AccountSheets";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Sheet } from "./Sheet";
import { Switch } from "./Switch";
import { THIS_MAC } from "../data/platform";

const MODES: readonly (readonly [MemoryModeV1, string])[] = [["on", "On"], ["learn_only", "Learn only"], ["private", "Private"]];
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
const RAISE_REFUSED = `Only the Connect app on ${THIS_MAC} can raise the limit. You can lower it here.`;

/** Brain's settings over the page: each agent's mode, Brain's models, the daily spend limit, learning from past work, and Forget everything behind a confirm. */
export function BrainSettings({ read, change, onPast, onClose }: { read: MemoryReadV1; change: (next: MemoryChangeV1) => Promise<void>; onPast: (() => void) | undefined; onClose: () => void }) {
  const [wiping, setWiping] = useState(false);
  const [savingProject, setSavingProject] = useState(false);
  const limit = read.spend.limitCents;
  const [dollars, setDollars] = useState(limit === null ? "" : (limit / 100).toFixed(2));
  const [refused, setRefused] = useState<string>();
  const cents = Math.round(Number(dollars) * 100);
  const fits = dollars.trim() !== "" && Number.isFinite(cents) && cents >= 1 && cents <= 100_000;
  const unsaved = fits && cents !== limit;

  const mode = (agentId: string, label: string, next: MemoryModeV1) => {
    change({ op: "mode", agentId, mode: next }).then(() => toast(`${label}: ${MODES.find(([value]) => value === next)![1]}.`), (error: unknown) => toast(said(error)));
  };
  const DEFAULT = "default";
  const ROLES = [["observer", "Writes notes", "Reads your agents' sessions"], ["reflector", "Shortens notes", "Keeps what Brain knows short"]] as const;
  const model = (role: "observer" | "reflector", next: string) => {
    const picked = next === DEFAULT ? null : next;
    change({ op: "model", ...read.learning.chosen, [role]: picked }).then(() => toast(picked === null ? "Connect picks Brain's model." : `Brain uses ${picked}.`), (error: unknown) => toast(said(error)));
  };
  const sessions = async (project: string, enabled: boolean) => {
    setSavingProject(true);
    try { await change({ op: "sessions", project, enabled }); }
    catch (error) {
      toast(error instanceof ControlTransportFailure && error.code === "connect_window_required" ? `Turn on session reading in the Connect app on ${THIS_MAC}.` : said(error));
    } finally { setSavingProject(false); }
  };
  const spend = () => {
    setRefused(undefined);
    change({ op: "spend", cents }).then(() => toast(`Brain may spend ${(cents / 100).toFixed(2)} dollars a day.`), (error: unknown) => {
      if (error instanceof ControlTransportFailure && error.code === "connect_window_required") setRefused(RAISE_REFUSED); else setRefused(said(error));
    });
  };
  const wipe = async () => {
    try { await change({ op: "forget_all" }); toast("Brain forgot everything."); onClose(); }
    catch (error) { toast(said(error)); }
  };

  if (wiping) return <Confirm title="Forget everything" say={`Brain forgets ${read.items.length === 1 ? "the one thing" : `all ${read.items.length.toLocaleString("en-GB")} things`} it knows. Your agents' sessions stay as they are, and Brain starts learning again from new work.`} act="Forget everything" keep="Keep it" onConfirm={wipe} onClose={() => setWiping(false)} />;
  return (
    <Sheet label="Brain settings" onClose={onClose}>
      <div className="panel acct-sheet brain-sheet">
        <div className="body-top"><h3>Brain settings</h3></div>
        <div className="scroll">
          <section>
            <h2>Agents</h2>
            <p className="line">On gives notes and learns. Learn only learns but gives no notes. Private does neither.</p>
            {read.agents.length === 0 ? <p className="a-none">No agent is attached yet.</p> : (
              <div className="list">
                {read.agents.map((agent) => (
                  <div key={agent.agentId} className="set">
                    <span>{agent.label}<small>{agent.added === 0 ? "Taught nothing yet" : `Taught ${agent.added.toLocaleString("en-GB")}`}</small></span>
                    <Select value={agent.mode} onValueChange={(next) => { const picked = MODES.find(([value]) => value === next); if (picked) mode(agent.agentId, agent.label, picked[0]); }}>
                      <SelectTrigger className="sel" aria-label={`Brain for ${agent.label}`}><SelectValue /></SelectTrigger>
                      <SelectContent>{MODES.map(([value, name]) => <SelectItem key={value} value={value}>{name}</SelectItem>)}</SelectContent>
                    </Select>
                  </div>
                ))}
              </div>
            )}
          </section>
          <section>
            <h2>Models</h2>
            <p className="line">Default uses the model you use most on your plan, else the cheapest model that passes Brain's check.</p>
            <div className="list">
              {ROLES.map(([role, name, does]) => (
                <div key={role} className="set">
                  <span>{name}<small>{`${does}. Now ${read.learning[role] ?? "none yet"}.`}</small></span>
                  <Select value={read.learning.chosen[role] ?? DEFAULT} onValueChange={(next) => model(role, next)}>
                    <SelectTrigger className="sel" aria-label={`Model that ${name.toLowerCase()}`}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT}>Default</SelectItem>
                      {[...new Set([...read.learning.models, read.learning.chosen[role] ?? DEFAULT])].filter((id) => id !== DEFAULT).map((id) => <SelectItem key={id} value={id}>{id}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </div>
          </section>
          <section>
            <h2>Read past sessions</h2>
            <p className="line">Let attached agents read past sessions, share work and use mail in the projects you choose. Unregistered folders allow only imports and shared conversations. This works even when Brain is off. Private sessions stay private.</p>
            {read.sessionReading.length === 0 ? <p className="a-none">Add a project or choose Past work to find projects.</p> : (
              <div className="list">
                {read.sessionReading.map(({ project, label, enabled, folder }) => (
                  <div key={project} className="set">
                    <span>{label}<small>{folder ?? project}</small></span>
                    {folder ? <Switch aria-label={`Read past sessions for ${folder}`} checked={enabled} disabled={savingProject} onCheckedChange={(on) => void sessions(project, on)} />
                      : <button type="button" className="btn sm" aria-label={`Revoke previous permission for ${project}`} disabled={savingProject} onClick={() => void sessions(project, false)}>Revoke</button>}
                  </div>
                ))}
              </div>
            )}
          </section>
          <section>
            <h2>Daily spend</h2>
            <div className="list">
              <div className="set wrap">
                <span>Brain may spend per day<small>Counts only model calls paid as you go. Calls on a plan are free here. Past this, Brain stops learning until tomorrow.</small></span>
                <div className="sched-line">
                  <span className="brain-dollar">$</span>
                  <input className="sched-num" type="number" min={0.01} max={1000} step={0.01} inputMode="decimal" aria-label="Dollars per day" value={dollars} onChange={(event) => { setDollars(event.target.value); setRefused(undefined); }} />
                  {unsaved ? <button type="button" className="btn sm main" onClick={spend}>Save</button> : null}
                </div>
                {refused ? <span className="changed brain-refused" role="alert">{refused}</span> : dollars.trim() !== "" && !fits ? <span className="changed quiet" role="status">Choose from $0.01 to $1,000.</span> : null}
              </div>
            </div>
          </section>
          <section>
            <h2>Enclavis</h2>
            <div className="list">
              <div className="set">
                <span>Sync Brain with Enclavis<small>Everything Brain knows and the chats it learned from go to your Enclavis team, and what Enclavis learns comes back. Off sends and takes nothing.</small></span>
                <Switch aria-label="Sync Brain with Enclavis" checked={read.cloudSync} onCheckedChange={(on) => { change({ op: "cloud_sync", enabled: on }).then(() => toast(on ? "Brain syncs with Enclavis." : "Brain sync with Enclavis is off."), (error: unknown) => toast(said(error))); }} />
              </div>
            </div>
          </section>
          <section>
            <h2>Past work</h2>
            <div className="list">
              <div className="set">
                <span>Learn from past work<small>{onPast ? "Pick sessions from before Brain was on. You see the cost first." : "Brain is learning from past work now."}</small></span>
                <button type="button" className="btn sm" disabled={!onPast} onClick={onPast}>Choose</button>
              </div>
            </div>
          </section>
          <section>
            <h2>Forget</h2>
            <div className="list">
              <div className="set">
                <span>Forget everything<small>Brain keeps nothing it learned so far.</small></span>
                <button type="button" className="btn sm danger" disabled={read.items.length === 0} onClick={() => setWiping(true)}>Forget everything</button>
              </div>
            </div>
          </section>
        </div>
        <div className="acct-foot"><div className="note-acts"><button type="button" className="btn" onClick={onClose}>Done</button></div></div>
      </div>
    </Sheet>
  );
}
