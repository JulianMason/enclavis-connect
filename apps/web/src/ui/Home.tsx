import { nudgeOf } from "../data/stages";
import { canOpenPane } from "../data/agent-state";
import { homeMarks, marksOf } from "../data/world";
import { SECTION_KEYS, type Attend, type SectionKey, type Stage, type World } from "../data/types";
import { Attention } from "./Attention";
import { actTop, type Box, growth, type Layout, NAV } from "./geometry";
import { ICONS } from "./icons";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "./Menu";
import { useWorkspaces } from "./workspaces-live";
import { WorkspaceMarks } from "../product-control/Workspaces";
import { FolderPath } from "./FolderPath";
import { Switch } from "./Switch";
import { useHolds } from "../product-control/Holds";

/* ==================== everything on Home but the goo ====================
   The four circles are liquid and live in the spine, because they morph into
   the rail, marks and all. Everything that hangs off them is here: the action
   that adds to it, the reassurance over the top of the set, the one
   suggestion under it, and the band of things that want you.

   The shape is deliberately the same whether this is the first launch or the
   thousandth. A separate onboarding dashboard would mean learning the app
   twice, and would mean the day it disappeared felt like something was lost. */

/* The set that has no circle. Kept beside NAV rather than inside the markup,
   so the ways in are one list somebody can read rather than circles and a
   button written far apart. */
const SIDE = ["packages"] as const;

export function Home({
  world, layout, box, stage, wants, shown, still, hover,
  setHover, onList, onAct, onAttend, onStart, onUpdate, onBench, onWorkspace,
}: {
  world: World;
  layout: Layout;
  /** The window as it actually is. */
  box: Box;
  stage: Stage;
  /* Everything that wants the user, counted and worded in one place above.
     Home read the scenario's own list until a waiting request could exist,
     and then the bell said four over a band showing three. */
  wants: Attend[];
  shown: boolean;
  still: boolean;
  hover: string | null;
  setHover: (key: string | null) => void;
  onList: (key: string) => void;
  onAct: (key: SectionKey) => void;
  onAttend: (item: Attend) => void;
  /* The one thing to do when there is nothing else to do, because Connect
     itself is not running. */
  onStart: () => void;
  /* Reading what a waiting Connect update changes, before installing it. */
  onUpdate: () => void;
  /* Opening a real agent in a real folder. */
  onBench: () => void;
  /* The saved workspaces, in the desktop window only: resume one, list them
     all, or start a new one. */
  onWorkspace?: (view: "new" | "all" | "resume", workspaceId?: string) => void;
}) {
  const saved = useWorkspaces(onWorkspace !== undefined)?.workspaces ?? [];
  const holds = useHolds();
  const paused = holds?.paused === true;
  const thingOf = (agentId: string) => (world.agents.rows ?? world.agents.marks).find((thing) => thing.agentControl?.agentId === agentId);
  /* Home says nothing when there is nothing to say. A working Connect explains
     itself: four circles, what is in each of them, and the way to add to
     them. A
     sentence over the top of that is the interface reading its own screen out
     loud.

     A broken one is different, but only where the header cannot say it. The
     word Stopped is already in the corner beside a dot, so a sentence saying
     Connect is stopped is the screen reading itself out loud. What is left
     here is the two states that carry a fact the header has no room for. */
  const down = stage.health === "Stopped";
  const hurt = stage.health === "Needs attention";
  const say = stage.health === "Recovering"
    ? "Connect stopped unexpectedly. Nothing was lost."
    : hurt && stage.stale
        /* Greyed counts and the words "is running" cannot both be true. When
           Connect has held itself back, the top line says so. */
        ? "Connect has paused itself. Nothing is running until this is settled."
        /* Paused by the owner: the one switch below, said once over the circles. */
        : paused && !down
          ? "Connect is paused. Harnesses cannot use your models, tools or room wake until you resume."
          : null;

  /* An agent with a certified pane is one you could be working in, so Home
     offers that in one press rather than making you walk to the agent, open
     it, and find the same button there. Ready is not the test: an agent
     Connect drives perfectly well can still have no pane certified for it. */
  const ready = marksOf(world, "agents").some(canOpenPane);

  /* Harnesses on this Mac that are not attached yet, so an empty Harnesses circle can say how many wait. */
  const found = (world.agents.rows ?? world.agents.marks).filter((thing) => thing.agentControl?.installed && !thing.agentControl.attached).length;
  const nudge = nudgeOf(world);
  /* A suggestion is for someone who is missing a piece. Somebody with a list
     of real problems does not also need advice. */
  /* A Mac with nothing on it needs no advice: the whole screen is already the
     advice. A suggestion is for somebody who has some of it and is missing a
     piece, and for nobody who has a list of real problems. */
  const bare = SECTION_KEYS.every((key) => world[key].marks.length === 0);
  const advise = nudge && !wants.length && !down && !bare;
  return (
    <div className={`home${shown ? " in" : ""}`} inert={!shown} aria-hidden={shown ? undefined : true}>
      {/* One line, and only when something is wrong. */}
      {say ? (
        <div className="say" style={{ top: Math.round(178 * growth(box)) + layout.lift(box) }}>
          <p className="say-1">{say}</p>
        </div>
      ) : null}

      {NAV.map((nav, i) => {
        const seat = layout.seat(i, box);
        const all = homeMarks(world, nav.key);
        const section = world[nav.key];
        const waiting = nav.key === "agents" && !all.length && found > 0;
        const act = waiting ? `Attach ${found} found` : section.act;
        return (
          <div key={nav.key}>
            {/* The action, always under its own set. Empty, it is the whole
                point of the node and says so in words; full, it shrinks to a
                plus and lets the inventory speak. A stopped Connect cannot add
                anything, so it does not offer to. */}
            <button
              className={`node-act${all.length ? " quiet" : ""}${hover === nav.key ? " lit" : ""}`}
              style={{ left: seat.left + seat.size / 2, top: actTop(seat), opacity: shown && !down ? 1 : 0 }}
              tabIndex={shown && !down ? 0 : -1}
              disabled={down}
              title={act}
              aria-label={act}
              onMouseEnter={() => setHover(nav.key)}
              onMouseLeave={() => setHover(null)}
              onClick={() => (waiting ? onList(nav.key) : onAct(nav.key))}
            >
              {ICONS["plus"]}
              {/* Empty, the node wears the product's own words for the action,
                  so all four are readable without being touched. Full, it
                  shrinks to a plus and lets the inventory speak. */}
              <span>{all.length ? "Add" : act}</span>
            </button>
          </div>
        );
      })}

      <div className="floor" style={{ top: layout.floor(box) }}>
        {/* The set with no circle of its own. Packages would otherwise be
            reachable only by opening Connections and finding a tab, which is
            somewhere to look rather than a way in. It is quieter than the
            nodes because it adds to what you already have. A stopped Connect
            adds nothing, so it does not offer to. */}
        {!down ? (
          <div className="more-acts">
            {SIDE.map((key) => (
              <button key={key} onClick={() => onAct(key)}>
                {ICONS[key]}<span>{world[key].act}</span>
              </button>
            ))}
            {/* One switch stops every harness call through Connect, and the same switch lets them through again. */}
            {holds ? (
              <label className="pause">
                <span>Pause Connect</span>
                <Switch checked={paused} onCheckedChange={(next) => void holds.pause(next)} />
              </label>
            ) : null}
          </div>
        ) : null}
        <Attention list={wants} onGo={onAttend} onAll={() => onList("attention")} still={still} />
        {advise && nudge ? (
          <p className="nudge">
            <span>{nudge.say}</span>
            <button onClick={() => onAct(nudge.to as SectionKey)}>{nudge.act}</button>
          </p>
        ) : null}
        {/* The notice reads what the update is for and opens the review. It
            never installs from here: what changes has to be readable before it
            changes. */}
        {stage.update ? (
          <p className="fresh">{ICONS["fresh"]}<span>{stage.update}</span>
            <button onClick={onUpdate}>Read what changed</button>
          </p>
        ) : null}
        {/* The one dominant action Home ever grows, and only when Connect
            itself is not running. It stands at the foot of the floor, under
            everything the floor had to say, because it is what to do next and
            not what this screen is. It used to sit directly under the nodes,
            where it read as part of the inventory and pushed the things that
            actually want you further down the page. */}
        {down ? (
          <button className="say-do low" onClick={onStart}>{ICONS["power"]}<span>Start Connect</span></button>
        ) : ready ? (
          <>
            <div className="bench">
              <button className="say-do low" onClick={onBench}>{ICONS["agents"]}<span>Open Harness Orchestration Pane</span></button>
              {/* The last five workspaces, each one press from opening again
                  with the same harnesses. With none saved there is nothing
                  to list, so there is no button. */}
              {onWorkspace && saved.length ? (
                <Menu>
                  <MenuTrigger asChild>
                    <button className="bench-more" aria-label="Saved workspaces" title="Saved workspaces">{ICONS.dotsUp}</button>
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
            <p className="say-do-note">Runs your attached harnesses side by side in one window, each in a folder you choose.</p>
          </>
        ) : null}
      </div>
    </div>
  );
}
