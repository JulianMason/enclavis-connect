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

/** The four sets you own, in the order the sidebar lists them. */
const CIRCLES: readonly { key: SectionKey; label: string }[] = [
  { key: "models", label: "Models" },
  { key: "agents", label: "Harnesses" },
  { key: "connections", label: "Connections" },
  { key: "skills", label: "Skills" },
];

/* Home is the same shape on the first launch and the thousandth: the four sets,
   what wants you, and what ran last. A broken Connect says so in one line. */
export function Home({
  world, stage, wants, still, onList, onAct, onAttend, onStart, onUpdate, onBench, onWorkspace, recent, unused,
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
}) {
  const saved = useWorkspaces(onWorkspace !== undefined)?.workspaces ?? [];
  const holds = useHolds();
  const paused = holds?.paused === true;
  const thingOf = (agentId: string) => (world.agents.rows ?? world.agents.marks).find((thing) => thing.agentControl?.agentId === agentId);
  const down = stage.health === "Stopped";
  const hurt = stage.health === "Needs attention";
  const say = stage.health === "Recovering"
    ? "Connect stopped unexpectedly. Nothing was lost."
    : hurt && stage.stale
      ? "Connect has paused itself. Nothing is running until this is settled."
      : paused && !down ? "Paused. Harnesses cannot use Connect." : null;
  /* The pane is offered once: Needs you installs it, Work opens it. */
  const ready = marksOf(world, "agents").some(canOpenPane) && !wants.some((want) => want.id === "workbench-update" && want.act === "Install");
  const found = (world.agents.rows ?? world.agents.marks).filter((thing) => thing.agentControl?.installed && !thing.agentControl.attached).length;
  const nudge = nudgeOf(world);
  const bare = SECTION_KEYS.every((key) => world[key].marks.length === 0);
  const advise = nudge && !wants.length && !down && !bare;
  const first = !nudge && ready && unused && !wants.length && !down;
  const flagged = (key: SectionKey) => wants.some((want) => want.to?.open === key);
  return (
    <div className="panel home-page" key="home">
      <div className="body-top"><h3 tabIndex={-1}>Home</h3></div>
      {say ? <p className="banner">{ICONS.warn}<span>{say}</span></p> : null}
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
      {wants.length ? (
        <section>
          <h2>Needs you</h2>
          <Attention list={wants} onGo={onAttend} onAll={() => onList("attention")} still={still} />
        </section>
      ) : null}
      {advise && nudge ? (
        <p className="banner quiet"><span>{nudge.say}</span>
          <button type="button" className="btn sm" onClick={() => onAct(nudge.to as SectionKey)}>{nudge.act}</button>
        </p>
      ) : null}
      {first ? (
        <p className="banner quiet"><span>Everything is in. Send your first prompt.</span>
          <button type="button" className="btn sm" onClick={onBench}>Open the pane</button>
        </p>
      ) : null}
      {stage.update ? (
        <p className="banner quiet">{ICONS.fresh}<span>{stage.update}</span>
          <button type="button" className="btn sm" onClick={onUpdate}>Read what changed</button>
        </p>
      ) : null}
      {!down && ready ? (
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
      {recent ? <Recent read={recent} onAll={() => onList("activity")} /> : null}
    </div>
  );
}
