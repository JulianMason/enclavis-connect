import { nudgeOf } from "../data/stages";
import { canOpenPane } from "../data/agent-state";
import { homeCount, homeMarks, marksOf } from "../data/world";
import { SECTION_KEYS, type Attend, type SectionKey, type Stage, type World } from "../data/types";
import { Attention } from "./Attention";
import { Face } from "./Cluster";
import { ICONS } from "./icons";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "./Menu";
import { useWorkspaces } from "./workspaces-live";
import { WorkspaceMarks } from "../product-control/Workspaces";
import { FolderPath } from "./FolderPath";
import { useHolds } from "../product-control/Holds";
import { Recent, type RecentRead } from "./Recent";
import { FirstRun, setUpWants } from "./FirstRun";
import { CopyName } from "./Note";
import { PhoneEntry } from "./Phone";
import type { Option } from "../flows/types";
import { findNow, setUpNow, useSetUp } from "../product-control/setup-run";
import { useEffect, useRef, useState } from "react";

/** The four sets you own, in the order the sidebar lists them. */
const CIRCLES: readonly { key: SectionKey; label: string }[] = [
  { key: "models", label: "Models" },
  { key: "agents", label: "Harnesses" },
  { key: "connections", label: "Connections" },
  { key: "skills", label: "Skills" },
];

/* Home is the same shape on the first launch and the thousandth: the four sets,
   what wants you, and what ran last. A broken Connect says so in one line. */
const SAMPLE = "Say hello and name the model you run on.";
/* Set when the person skips or finishes the first run, so it does not take the window again. */
const LEFT = "connect.setup.left";

export function Home({
  world, stage, wants: theirs, still, onList, onAct, onAttend, onStart, onUpdate, onBench, onWorkspace, recent, unused, onPlace, onRefresh, onHarness,
}: {
  world: World;
  stage: Stage;
  wants: Attend[];
  still: boolean;
  onList: (key: string) => void;
  onAct: (key: SectionKey) => void;
  onAttend: (item: Attend) => void;
  onStart: () => void;
  onUpdate: () => void;
  onBench: () => void;
  onWorkspace?: (view: "new" | "all" | "resume", workspaceId?: string) => void;
  recent?: RecentRead;
  /** Nothing but the attach check has used Connect yet. */
  unused?: boolean;
  /** Production only: opens the sign in for one plan. Its presence turns on the first run card. */
  onPlace?: (option: Option) => void;
  onRefresh?: () => unknown;
  /** Opens one harness's page. */
  onHarness?: (name: string) => void;
}) {
  const saved = useWorkspaces(onWorkspace !== undefined)?.workspaces ?? [];
  const holds = useHolds();
  const paused = holds?.paused === true;
  const thingOf = (agentId: string) => (world.agents.rows ?? world.agents.marks).find((thing) => thing.agentControl?.agentId === agentId);
  const down = stage.health === "Stopped";
  const agents = world.agents.rows ?? world.agents.marks;
  const hasModel = homeCount(world, "models") > 0;
  const harness = agents.find((thing) => thing.agentControl?.attached && thing.pane === "certified");
  const setUp = useSetUp();
  /* Until a harness is attached, Home is the one press set up and what it left for you. */
  useEffect(() => { if (onPlace && !harness && !down && setUp.phase === "idle") void findNow(); }, [onPlace, harness, down, setUp.phase]);
  const fresh = onPlace !== undefined && !down && (setUp.phase === "running" || !harness && (!hasModel || setUp.lines.some((line) => line.state === "todo")));
  const fixes = onPlace ? setUpWants(setUp, hasModel, (agentId) => agents.some((thing) => thing.agentControl?.agentId === agentId && thing.agentControl.attached)) : [];
  const wants = [...fixes, ...theirs.filter((want) => !fresh || (want.id !== "first-model" && want.id !== "first-harness"))];
  const attend = (item: Attend) => { if (item.id.startsWith("setup:") && !item.to) void setUpNow(onRefresh, item.id.slice("setup:".length)); else onAttend(item); };
  /* Until it is skipped or done, the first run is the whole window. A run in progress holds it,
     so its ticks settle in place before Home comes back. */
  const [left, setLeft] = useState(() => { try { return localStorage.getItem(LEFT) === "1"; } catch { return false; } });
  const [held, setHeld] = useState(false);
  const leave = () => { setHeld(false); setLeft(true); try { localStorage.setItem(LEFT, "1"); } catch { /* it opens again next launch */ } };
  const back = () => { setLeft(false); try { localStorage.removeItem(LEFT); } catch { /* nothing kept */ } void findNow(); };
  const clean = held && setUp.phase === "settled" && !setUp.error && !setUp.lines.some((line) => line.state === "failed" || line.state === "needs_person");
  useEffect(() => { if (!clean) return; const done = setTimeout(leave, 1200); return () => clearTimeout(done); }, [clean]);
  const hurt = stage.health === "Needs attention";
  const say = stage.health === "Recovering"
    ? "Connect stopped unexpectedly. Nothing was lost."
    : hurt && stage.stale
      ? "Connect has paused itself. Nothing is running until this is settled."
      : paused && !down ? "Paused. Harnesses cannot use Connect." : null;
  /* The pane is offered once: Needs you installs it, Work opens it. */
  const ready = marksOf(world, "agents").some(canOpenPane) && !wants.some((want) => want.id === "workbench-update" && want.act === "Install");
  const found = agents.filter((thing) => thing.pane === "certified" && thing.agentControl?.installed && !thing.agentControl.attached).length;
  const nudge = nudgeOf(world);
  const bare = SECTION_KEYS.every((key) => world[key].marks.length === 0);
  const advise = nudge && !wants.length && !down && !bare && !fresh;
  /* A model and an attached harness are all a first prompt needs. */
  const first = hasModel && harness && unused && !down && !fresh;
  const flagged = (key: SectionKey) => wants.some((want) => want.to?.open === key);
  const welcome = onPlace !== undefined && !down && !left && (fresh || held);
  /* The page that held the focus is gone when Home comes back, so the heading takes it. */
  const top = useRef<HTMLHeadingElement>(null);
  const was = useRef(welcome);
  useEffect(() => { if (was.current && !welcome && document.activeElement === document.body) top.current?.focus(); was.current = welcome; }, [welcome]);
  if (welcome) {
    return <FirstRun hasModel={hasModel} still={still} fixes={fixes} onPlace={onPlace} onKey={() => onList("add-provider")} onHarness={onHarness ?? (() => onList("agents"))}
      onFix={attend} onSetUp={() => { setHeld(true); void setUpNow(onRefresh); }} onLeave={leave} />;
  }
  return (
    <div className="panel home-page act-col" key="home">
      <div className="body-top"><h3 ref={top} tabIndex={-1}>Home</h3></div>
      {say ? <p className="banner">{ICONS.warn}<span>{say}</span></p> : null}
      {fresh ? (
        <p className="banner quiet">{ICONS.enclavis}<span>Finish setting up Connect.</span>
          <span className="act-row"><button type="button" className="btn sm" onClick={back}>Set up</button></span>
        </p>
      ) : null}
      <section className="circles" aria-label="Summary">
        {CIRCLES.map(({ key, label }) => {
          /* Only real logos stand in the circle, each once; with none, the section's one icon does. */
          const marks = homeMarks(world, key).filter((thing, at, all) => (thing.logo ?? thing.mark) !== undefined && all.findIndex((other) => (other.logo ?? other.mark) === (thing.logo ?? thing.mark)) === at).slice(0, 3);
          const count = homeCount(world, key);
          const flag = flagged(key);
          return (
            <div key={key} className="circle-seat">
              <button
                type="button" className={`circle${stage.stale ? " stale" : ""}`}
                aria-label={`${label}, ${count}${flag ? ", needs you" : ""}`}
                onClick={() => onList(key)}
              >
                {flag ? <span className="flag" aria-hidden="true" /> : null}
                <span className="marks">{marks.length ? marks.map((thing) => <Face key={thing.name} item={thing} />) : ICONS[key]}</span>
                <b className="num">{count}</b>
                <span>{label}</span>
              </button>
              {down ? null : (
                <button
                  type="button" className="btn sm"
                  onClick={() => (key === "agents" && !count && found > 0 ? onList(key) : onAct(key))}
                >{key === "agents" && !count && found > 0 ? `Attach ${found} found` : world[key].act}</button>
              )}
            </div>
          );
        })}
      </section>
      {down ? (
        <div className="acts"><button type="button" className="btn main" onClick={onStart}>{ICONS.power}<span>Start Connect</span></button></div>
      ) : null}
      {first ? (
        <section>
          <h2>Send your first prompt</h2>
          <p className="banner quiet"><span>Start a new {harness.name} session, then send: {SAMPLE}</span>
            <span className="act-row"><CopyName name={SAMPLE} label="Copy" className="btn sm" /></span>
          </p>
        </section>
      ) : null}
      {wants.length ? (
        <section className="act-col">
          <h2>Needs you</h2>
          <Attention list={wants} onGo={attend} onAll={() => onList("attention")} still={still} />
        </section>
      ) : null}
      {advise && nudge ? (
        <p className="banner quiet"><span>{nudge.say}</span>
          <span className="act-row"><button type="button" className="btn sm" onClick={() => onAct(nudge.to as SectionKey)}>{nudge.act}</button></span>
        </p>
      ) : null}
      {stage.update ? (
        <p className="banner quiet">{ICONS.fresh}<span>{stage.update}</span>
          <span className="act-row"><button type="button" className="btn sm" onClick={onUpdate}>Read what changed</button></span>
        </p>
      ) : null}
      {!down && ready && !fresh ? (
        <section>
          <h2>Work</h2>
          <div className="list">
            <div className="set">{ICONS.agents}
              <span>Harness Orchestration Pane<small>Harnesses side by side</small></span>
              <button type="button" className="btn main" onClick={onBench}>Open</button>
              {onWorkspace && saved.length ? (
                <Menu>
                  <MenuTrigger asChild>
                    <button type="button" className="btn round" aria-label="Saved workspaces" title="Saved workspaces">{ICONS.dotsUp}</button>
                  </MenuTrigger>
                  <MenuContent side="bottom" align="end" className="bench-menu">
                    {saved.slice(0, 5).map((workspace) => (
                      <MenuItem key={workspace.workspaceId} className="bench-saved" onSelect={() => onWorkspace("resume", workspace.workspaceId)}>
                        <span className="bench-what">
                          <span className="bench-name">{workspace.name}</span>
                          {workspace.folderState === "missing" ? <span className="bench-gone">Folder not found</span> : <FolderPath path={workspace.folder} className="bench-where" />}
                        </span>
                        <WorkspaceMarks harnesses={workspace.harnesses} thingOf={thingOf} />
                      </MenuItem>
                    ))}
                    <MenuSeparator />
                    <MenuItem onSelect={() => onWorkspace("all")}>{ICONS.activity}<span>All workspaces</span></MenuItem>
                    <MenuItem onSelect={() => onWorkspace("new")}>{ICONS.plus}<span>New workspace</span></MenuItem>
                  </MenuContent>
                </Menu>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}
      {down ? null : <PhoneEntry />}
      {recent ? <Recent read={recent} onAll={() => onList("activity")} /> : null}
    </div>
  );
}
