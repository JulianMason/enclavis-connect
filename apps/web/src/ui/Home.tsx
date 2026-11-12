import { nudgeOf } from "../data/stages";
import { canOpenPane } from "../data/agent-state";
import { homeMarks, marksOf } from "../data/world";
import { SECTION_KEYS, type Attend, type SectionKey, type Stage, type World } from "../data/types";
import { Attention } from "./Attention";
import { Cluster } from "./Cluster";
import { actTop, type Box, clusterTop, growth, type Layout, NAV } from "./geometry";
import { ICONS } from "./icons";
import { wears } from "./faces";

/* ==================== everything on Home but the goo ====================
   The three circles are liquid and live in the spine, because they morph into
   the rail. Everything that hangs off them is here: the marks under each one,
   the action that adds to it, the reassurance over the top of the set, the one
   suggestion under it, and the band of things that want you.

   The shape is deliberately the same whether this is the first launch or the
   thousandth. A separate onboarding dashboard would mean learning the app
   twice, and would mean the day it disappeared felt like something was lost. */

/* The sets that have no circle, in the order the plan names them. Kept beside
   NAV rather than inside the markup, so the ways in are one list somebody can
   read rather than three circles and two buttons written far apart. */
const SIDE = ["skills", "packages"] as const;

export function Home({
  world, layout, box, stage, wants, shown, still, shadow, zoom, hover,
  setZoom, setHover, onThing, onList, onAct, onAttend, onStart, onUpdate, onBench,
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
  shadow: string;
  zoom: string | null;
  hover: string | null;
  setZoom: (key: string | null) => void;
  setHover: (key: string | null) => void;
  onThing: (key: SectionKey, name: string) => void;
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
}) {
  /* Home says nothing when there is nothing to say. A working Connect explains
     itself: three circles, what is in each of them, and the way to add to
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
        : null;

  /* An agent with a certified pane is one you could be working in, so Home
     offers that in one press rather than making you walk to the agent, open
     it, and find the same button there. Ready is not the test: an agent
     Connect drives perfectly well can still have no pane certified for it. */
  const ready = marksOf(world, "agents").some(canOpenPane);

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
        /* When the marks are on the circle, the row under it would be the same
           marks twice. The name takes that line instead, because a circle full
           of logos no longer has room to say what it is. */
        const inside = wears(world, nav.key);
        return (
          <div key={nav.key}>
            {inside ? (
              <div
                className="node-word"
                style={{ left: seat.left + seat.size / 2, top: clusterTop(seat), opacity: shown ? 1 : 0 }}
              >
                {nav.label}
              </div>
            ) : null}
            <Cluster
              all={all}
              cx={seat.left + seat.size / 2}
              top={clusterTop(seat)}
              shown={shown && !inside && all.length > 0}
              expanded={zoom === nav.key}
              dimmed={!!zoom && zoom !== nav.key}
              onEnter={() => { setZoom(nav.key); setHover(nav.key); }}
              onLeave={() => { setZoom(null); setHover(null); }}
              onPick={(name) => onThing(nav.key, name)}
              onMore={() => onList(nav.key)}
              shadow={shadow}
              still={still}
            />
            {/* The action, always under its own set. Empty, it is the whole
                point of the node and says so in words; full, it shrinks to a
                plus and lets the inventory speak. A stopped Connect cannot add
                anything, so it does not offer to. */}
            <button
              className={`node-act${all.length ? " quiet" : ""}${hover === nav.key || (advise && nudge?.to === nav.key) ? " lit" : ""}`}
              style={{ left: seat.left + seat.size / 2, top: actTop(seat), opacity: shown && !down ? 1 : 0 }}
              tabIndex={shown && !down ? 0 : -1}
              disabled={down}
              title={section.act}
              onMouseEnter={() => setHover(nav.key)}
              onMouseLeave={() => setHover(null)}
              onClick={() => onAct(nav.key)}
            >
              {ICONS["plus"]}
              {/* Empty, the node wears the product's own words for the action,
                  so all three are readable without being touched. Full, it
                  shrinks to a plus and lets the inventory speak. */}
              <span>{all.length ? "Add" : section.act}</span>
            </button>
          </div>
        );
      })}

      <div className="floor" style={{ top: layout.floor(box) }}>
        {/* The two sets with no circle of their own. Home offers five ways in
            and was showing three: skills and packages were reachable only by
            opening Connections and finding a tab, which is somewhere to look
            rather than a way in. They are quieter than the nodes because both
            add to agents you already have. A stopped Connect adds nothing, so
            it does not offer to. */}
        {!down ? (
          <div className="more-acts">
            {SIDE.map((key) => (
              <button key={key} onClick={() => onAct(key)}>
                {ICONS[key]}<span>{world[key].act}</span>
              </button>
            ))}
          </div>
        ) : null}
        <Attention list={wants} onGo={onAttend} onAll={() => onList("attention")} still={still} />
        {/* The sentence says why. The step itself is the lit action under
            its circle, so Home never offers the same step twice. */}
        {advise && nudge ? <p className="nudge">{nudge.say}</p> : null}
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
          <button className="say-do low" onClick={onBench}>{ICONS["agents"]}<span>Open agent pane</span></button>
        ) : null}
      </div>
    </div>
  );
}
