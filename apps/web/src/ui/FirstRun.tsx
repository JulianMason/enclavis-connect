import { useEffect, useRef, type CSSProperties } from "react";

import { agentFace } from "../data/agents";
import { THIS_MAC } from "../data/platform";
import type { Attend } from "../data/types";
import type { Option } from "../flows/types";
import type { SetUpLineV1 } from "../../../../packages/connect/src/contracts/set-up";
import { findNow, flip, ticked, useSetUp, type SetUpView } from "../product-control/setup-run";
import { ICONS } from "./icons";
import { Mark } from "./Mark";
import { HarnessChoices, ModelChoices } from "./SetUpChoices";
import { FoundTile } from "./SetUpTile";

/* The page that fixes what a line names. A failed add leaves no entry behind, so a model or a
   server opens its list, where it is added again. A Skill that waits for a harness opens Harnesses. */
const fixOf = (line: SetUpLineV1): Pick<Attend, "act" | "to"> =>
  line.state === "failed" || line.need === "window" || line.need === "model" || line.reason === "conflict" && line.kind !== "skill" ? { act: "Try again" }
    : line.kind === "model" ? { act: "Open Models", to: { open: "models" } }
      : line.kind === "server" || line.reason === "tools_not_configured" ? { act: "Open Connections", to: { open: "connections" } }
        : line.kind === "harness" ? { act: `Open ${line.label}`, to: { open: "agents", detail: line.label } }
          : line.reason === "conflict" ? { act: "Open Harnesses", to: { open: "agents" } }
            : line.kind === "skill" ? { act: "Open Skills", to: { open: "skills" } }
              : { act: "Open Packages", to: { open: "packages" } };

/** What the set up left for the person, as Needs you items with one button each. A found sign in
    that ran out needs the person before any press, so its line shows once the look is done. */
export const setUpWants = (view: SetUpView, hasModel: boolean, attached: (agentId: string) => boolean): Attend[] => view.phase !== "settled" && view.phase !== "ready" ? [] : view.lines.flatMap((line): Attend[] => {
  if (line.state !== "failed" && line.state !== "needs_person") return [];
  if (line.agentId && attached(line.agentId)) return [];
  /* With no model yet, the page itself offers the sign in and the key. */
  if (line.need === "model" && !hasModel) return [];
  const face = line.kind === "harness" ? agentFace(line.label) : { icon: "connections" };
  const words = line.signIn?.expired ? { title: `${line.signIn.harness} sign in ran out`, body: "Sign in again in Models." }
    : { title: line.state === "failed" ? `${line.label} did not set up` : `${line.label} needs you`, body: line.said ?? "Connect could not do this by itself." };
  return [{
    id: `setup:${line.id}`, ...words,
    level: line.state === "failed" ? "Blocked" : "Waiting",
    ...fixOf(line),
    ...face,
  }];
});

const plural = (count: number) => `${count} ${count === 1 ? "thing" : "things"}`;

/** The first run, as the whole window: what Connect found here as tiles to tick, and one button that sets them up. */
export function FirstRun({ hasModel, still, fixes, onPlace, onKey, onHarness, onFix, onSetUp, onLeave }: {
  hasModel: boolean;
  still: boolean;
  /** What the last run left, one line each. */
  fixes: Attend[];
  /** Opens the sign in for one plan. */
  onPlace: (option: Option) => void;
  /** Opens the provider list to paste a key. */
  onKey: () => void;
  /** Opens one harness's page, where it installs. */
  onHarness: (name: string) => void;
  onFix: (item: Attend) => void;
  onSetUp: () => void;
  onLeave: () => void;
}) {
  const view = useSetUp();
  /* The button that opened the page is gone, so the heading takes the focus. */
  const top = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (document.activeElement === document.body) top.current?.focus(); }, []);
  const running = view.phase === "running";
  const looking = view.phase === "idle" || view.phase === "finding";
  const settled = view.phase === "settled";
  const todo = view.lines.filter((line) => line.state === "todo");
  const picked = todo.filter((line) => ticked(line, view.flips));
  /* No model in Connect and none ticked or on its way: the page offers the sign in and the key. */
  const needsModel = !hasModel && !view.lines.some((line) => line.kind === "model" && (line.state === "done" || line.state === "working" || ticked(line, view.flips)));
  const models = needsModel && (view.phase === "ready" || settled);
  const harnesses = view.phase === "ready" && !view.lines.some((line) => line.kind === "harness");
  const stuck = view.lines.filter((line) => line.state === "failed" || line.state === "needs_person").length;
  const sub = looking ? `Looking at ${THIS_MAC}…`
    : view.error ?? (settled ? stuck ? `${plural(stuck)} ${stuck === 1 ? "needs" : "need"} you.` : "Connect is set up."
      : view.lines.length ? `Found ${plural(view.lines.length)} on ${THIS_MAC}.` : `Nothing found on ${THIS_MAC}.`);
  const helper = !running && !settled && todo.length > 0 && picked.length === 0 ? "Tap a tile to tick it." : null;
  const ink = running ? { label: "Setting up…" }
    : picked.length ? { label: picked.length < todo.length ? `Set up ${picked.length}` : picked.length > 1 ? "Set up all" : "Set up", act: onSetUp }
      : settled ? { label: "Open Home", act: onLeave }
        : todo.length || looking ? { label: "Set up" }
          : { label: "Look again", act: () => void findNow() };
  /* Every group shares one set of tracks, so their edges line up. Found tiles alone take the
     count that leaves the last row least empty. */
  const found = view.lines.length;
  const cols = models || harnesses ? 4 : found <= 4 ? Math.max(found, 1) : found % 4 === 0 || found % 4 === 3 ? 4 : 3;
  const groups = (view.lines.length ? 1 : 0) + (models ? 1 : 0) + (harnesses ? 1 : 0);
  return (
    <div className="panel welcome" key="welcome">
      <header className="welcome-head">
        <Mark size={48} still={still} />
        <h1 ref={top} tabIndex={-1}>Set up Enclavis Connect</h1>
        <p id="set-up-said" role="status">{sub}</p>
        {helper ? <p className="welcome-helper">{helper}</p> : null}
      </header>
      <div className="welcome-body" style={{ "--cols": cols } as CSSProperties}>
        {view.lines.length ? (
          <section className="tiles-group" aria-labelledby={groups > 1 ? "found-here" : undefined} aria-label={groups > 1 ? undefined : "Found"}>
            {groups > 1 ? <h2 id="found-here">Found</h2> : null}
            <div className="tiles">
              {view.lines.map((line) => <FoundTile key={line.id} line={line} on={ticked(line, view.flips)} running={running} onFlip={(on) => flip(line.id, on)} />)}
            </div>
          </section>
        ) : null}
        {models ? <ModelChoices onPlace={onPlace} onKey={onKey} /> : null}
        {harnesses ? <HarnessChoices onOpen={onHarness} /> : null}
        {fixes.length ? (
          <ul className="fixes">{fixes.map((item) => (
            <li key={item.id} className="banner">{ICONS.warn}<span><b>{item.title}.</b> {item.body}</span>
              <button type="button" className="btn sm" onClick={() => onFix(item)}>{item.act}</button>
            </li>
          ))}</ul>
        ) : null}
      </div>
      <footer className="welcome-foot">
        <button type="button" className="btn main" aria-disabled={!ink.act || undefined} aria-busy={running || undefined} aria-describedby="set-up-said" onClick={ink.act}>
          {running ? <span className="spin" aria-hidden="true" /> : null}{ink.label}
        </button>
        {ink.act === onLeave ? null : <button type="button" className="btn" onClick={onLeave}>Skip for now</button>}
      </footer>
    </div>
  );
}
