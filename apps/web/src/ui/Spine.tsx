import { Liquid } from "liquid-gooey";

import { homeCount } from "../data/world";
import { LENSES } from "../data/ways";
import type { Action } from "../flows/lifecycle";
import type { World } from "../data/types";
import { BEAD, bead, type Box, coreY, cx, MORPH, NAV, type Layout } from "./geometry";
import { markIn } from "./icons";

import { hasReal, realLogo } from "./logos";
import { ICONS } from "./icons";
import { faceOf, type Recency } from "./faces";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "./Menu";

/** What the unavailable rows point at, named once so the rows and the note
 *  cannot drift apart. */
const OFF_NOTE = "menu-unavailable-why";

/** Everything the goo holds as one body: Connect itself at the core, the three
 *  inventory nodes, the usage button with its lenses, and the application menu.
 *
 *  The nodes are one component in three places. Each is a set you own with one
 *  action that adds to it, so none of them may be drawn as a lesser kind of
 *  thing than the others. */
export function Spine({
  world, recency, shadow, ready, spine, layout, box, still, open, detail, flow, usage, index, stale,
  menu, actions, fan, holdFan, setHover, onCore, onList, onFold, onUsage, onLens, onMenu, onAction,
}: {
  world: World;
  /** Which things were used last, so a circle shows those first. */
  recency: Recency;
  shadow: string;
  ready: boolean;
  spine: boolean;
  layout: Layout;
  /** The window as it actually is. Every seat below is worked out from it. */
  box: Box;
  still: boolean;
  open: string | null;
  detail: string | null;
  flow: boolean;
  usage: boolean;
  index: number;
  /** Counts are from the last time Connect ran, so the node shows them greyed
   *  rather than claiming they are true right now. */
  stale: boolean;
  menu: boolean;
  actions: Action[];
  fan: boolean;
  holdFan: (on: boolean) => void;
  setHover: (key: string | null) => void;
  onCore: () => void;
  onList: (key: string) => void;
  onFold: () => void;
  onUsage: () => void;
  onLens: (key: string) => void;
  onMenu: (open: boolean) => void;
  onAction: (action: Action) => void;
}) {
  /* Reduced motion is not a slower morph, it is no morph. The engine is told
     to stop tracking shape, so a node arrives where it belongs instead of
     travelling there. */
  const morph = still ? { shape: false as const, bounce: 0, speed: 3 } : MORPH;

  /* Before the mark is whole every structure node is a 9px bead inside the
     core, so the whole group reads as one circle. They fly out from it.
     Shrinking the box is the only honest way to hide a liquid item: the engine
     cannot see opacity. */
  const coreStyle = !ready
    ? { left: cx(box) - 4.5, top: coreY(box, layout) - 4.5, ...BEAD }
    : spine
      ? { left: 18, top: 18, width: 48, height: 48, borderRadius: 16 }
      : { left: cx(box) - 50, top: coreY(box, layout) - 50, width: 100, height: 100, borderRadius: 50 };

  const satStyle = (i: number, active: boolean) => {
    if (!ready) return bead(box, layout);
    /* 64px pitch on a 48px button leaves a 16px waist. The goo still bridges it
       into one spine, but you can count every control. */
    if (spine) return {
      left: 18, top: 96 + i * 64,
      width: active ? 62 : 48, height: 48,
      borderRadius: active ? "16px 24px 24px 16px" : 16,
    };
    const seat = layout.seat(i, box);
    return { left: seat.left, top: seat.top, width: seat.size, height: seat.size, borderRadius: seat.size / 2 };
  };

  /* Connect itself sits in the bottom corner of whatever window it is in, so
     it is in the same place on every screen: the last thing down the left. */
  const trigStyle = !ready ? bead(box, layout) : { left: 22, top: box.h - 68, width: 40, height: 40, borderRadius: 20 };
  /* Usage sits directly above the menu button, near enough that the goo holds
     the two of them as one corner control. */
  const usageStyle = !ready ? bead(box, layout) : { left: 22, top: box.h - 116, width: 40, height: 40, borderRadius: 20 };

  /* The lenses swing out of the usage button on a quarter arc, up first and
     round to the right. Closed, each one sits inside the usage button, and the
     goo draws them out of it and swallows them again. */
  const lensStyle = (i: number) => {
    if (!ready || !fan) return { ...usageStyle, opacity: 0 };
    /* 58px out from a 40px button leaves a 19px waist, the same waist the rail
       runs on, so the goo keeps a thread on every one of them. */
    const angle = ((-90 + i * 45) * Math.PI) / 180;
    return {
      left: 42 + Math.cos(angle) * 58 - 19,
      top: box.h - 96 + Math.sin(angle) * 58 - 19,
      width: 38, height: 38, borderRadius: 19, opacity: 1,
    };
  };

  /* One reason, not one per row: all the unavailable rows are unavailable
     for the same reason, so it is said once, at the head of the menu. */
  const off = actions.find((a) => a.off)?.off ?? null;

  /* Each item wrapper is an inline block with a transform, so it is the box its
     node is placed in. On a line of text those boxes sat on the baseline, 15px
     under the canvas top. A flex row puts every one of them at the corner. */
  return (
    <Liquid
      style={{ position: "absolute", inset: 0, zIndex: 2, pointerEvents: "none", display: "flex" }}
      blur={13} contrast={19} fill="var(--liquid)" shadow={shadow} filterPadding={56}
    >
      <Liquid.Item morph={morph}>
        {/* The mark is the way back to Home from anywhere, so it answers the
            keyboard the same as the mouse. */}
        <button
          type="button"
          className="node core" style={coreStyle} onClick={onCore} title="Connect"
          onKeyDown={(e) => { if (e.key === " ") e.preventDefault(); }}
        ></button>
      </Liquid.Item>

      {NAV.map((nav, i) => {
        const active = open === nav.key;
        const count = homeCount(world, nav.key);
        const face = spine ? undefined : faceOf(world, nav.key, recency);
        return (
          <Liquid.Item key={nav.key} morph={morph}>
            <button
              type="button"
              className={`node sat${active ? " on" : ""}${spine ? " small" : ""}${stale ? " stale" : ""}`}
              style={satStyle(i, active)}
              onClick={() => { if (active && !detail && !flow) onFold(); else onList(nav.key); }}
              onKeyDown={(e) => { if (e.key === " ") e.preventDefault(); }}
              onMouseEnter={() => setHover(nav.key)}
              onMouseLeave={() => setHover(null)}
              title={`${nav.label} · ${count}`}
            >
              {/* In the spine the face falls to the icon alone, because the
                  page beside it is already titled and a 48px button is no
                  place to recognise a logo.

                  On the canvas every circle is one stack: what is in the set,
                  how many, and the name. The top line is the marks of what is
                  in the set, the ones used last first, and the icon of the
                  section when the set is empty. */}
              <span className="sat-face">
                {face ? (
                  <span className="sat-grid">
                    {face.shown.map((item) => (
                      /* Colour is the signal, and it says one thing: this is
                         connected and approved. Anything found but not
                         attached, or still waiting on your answer, keeps its
                         shape and loses its colour. */
                      <span
                        className={`ava${item.warn ? " warn" : ""}${item.idle || item.warn ? " off-colour" : ""}`}
                        key={item.name}
                      >
                        {hasReal(item.name) ? realLogo(item.name) : markIn(item)}
                      </span>
                    ))}
                    {face.rest > 0 ? <span className="ava more"><span className="ava-text">+{face.rest}</span></span> : null}
                  </span>
                ) : ICONS[nav.key]}
                <span className="n num">{count}</span>
                <span className="sat-word">{nav.label}</span>
              </span>
            </button>
          </Liquid.Item>
        );
      })}

      {/* the droplet trails the active rail button on the library's spring */}
      <Liquid.Item effect="move" move={{ springiness: 0.42, wobble: 0.5, trail: 0.6, stretch: 0.42 }}>
        <div
          className="drop on-liquid"
          style={{ left: 76, top: index >= 0 ? 96 + index * 64 + 19 : -40, opacity: index >= 0 ? 1 : 0 }}
        ></div>
      </Liquid.Item>

      {LENSES.map((l, i) => (
        <Liquid.Item key={l.key} morph={morph}>
          <button
            className="node lens on-liquid"
            style={lensStyle(i)}
            tabIndex={fan ? 0 : -1}
            title={`Usage · ${l.title}`}
            onMouseEnter={() => holdFan(true)}
            onMouseLeave={() => holdFan(false)}
            onFocus={() => holdFan(true)}
            onBlur={() => holdFan(false)}
            onClick={() => onLens(l.key)}
          >{ICONS[l.icon]}</button>
        </Liquid.Item>
      ))}

      <Liquid.Item morph={morph}>
        <button
          className={`node trig usage on-liquid${usage ? " on" : ""}`}
          style={usageStyle}
          onClick={() => { if (usage) onFold(); else onUsage(); }}
          onMouseEnter={() => holdFan(true)}
          onMouseLeave={() => holdFan(false)}
          onFocus={() => holdFan(true)}
          onBlur={() => holdFan(false)}
          aria-label="Usage" title="Usage: calls, tokens and spend"
        >{ICONS.usage}</button>
      </Liquid.Item>

      {/* The menu is one surface hung on the window beside the button, not a
          column of pills in the goo: pills over the page read as part of it
          and could not be read over a busy list. */}
      <Liquid.Item morph={morph}>
        <Menu open={menu} onOpenChange={onMenu}>
          <MenuTrigger asChild>
            <button
              className="node trig on-liquid" style={trigStyle}
              aria-label="Connect menu" title="Connect menu: account, activity and updates"
            >{ICONS.dots}</button>
          </MenuTrigger>
          <MenuContent side="top" align="start" className="corner-menu"
            onEscapeKeyDown={(e) => e.stopPropagation()}
          >
            {off ? <><MenuLabel id={OFF_NOTE}>{off}</MenuLabel><MenuSeparator /></> : null}
            {actions.map((action) => (
              <MenuItem
                key={action.label} danger={!!action.danger} out={!!action.off}
                aria-disabled={action.off ? true : undefined}
                aria-describedby={action.off ? OFF_NOTE : undefined}
                onSelect={() => onAction(action)}
              >{ICONS[action.icon]}<span>{action.label}</span></MenuItem>
            ))}
          </MenuContent>
        </Menu>
      </Liquid.Item>
    </Liquid>
  );
}
