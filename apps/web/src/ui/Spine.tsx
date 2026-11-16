import { Liquid } from "liquid-gooey";
import { useEffect, useRef, useState } from "react";

import { homeCount } from "../data/world";
import { type Action, MENU, menuPitch, menuTop } from "../flows/lifecycle";
import type { World } from "../data/types";
import { BEAD, bead, type Box, coreY, cx, MORPH, NAV, type Layout } from "./geometry";
import { ICONS } from "./icons";
import { Cluster } from "./Cluster";
import { faceOf, type Recency } from "./faces";
import { menuKeys } from "./menuKeys";
import { Menu, MenuContent, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "./Menu";
import { APPEARANCES, useAppearance } from "./theme";
import { useTouchId } from "./touchId";

/** What the unavailable rows point at, named once so the rows and the note
 *  cannot drift apart. */
const OFF_NOTE = "menu-unavailable-why";
const MENU_ID = "connect-menu";
/** The gap the goo needs to keep the column apart from a circle above it. */
const MENU_CLEAR = 24;
const word = (choice: string): string => choice.charAt(0).toUpperCase() + choice.slice(1);

/** Everything the goo holds as one body: Connect itself at the core, the three
 *  inventory nodes, the usage button, and the application menu.
 *
 *  The nodes are one component in three places. Each is a set you own with one
 *  action that adds to it, so none of them may be drawn as a lesser kind of
 *  thing than the others. */
export function Spine({
  world, recency, shadow, ready, spine, layout, box, still, open, detail, flow, usage, index, stale,
  menu, actions, setHover, onCore, onList, onFold, onUsage, onMenu, onAction, onFind,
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
  setHover: (key: string | null) => void;
  onCore: () => void;
  onList: (key: string) => void;
  onFold: () => void;
  onUsage: () => void;
  onMenu: (open: boolean) => void;
  onAction: (action: Action) => void;
  /** Opens the one search over everything. */
  onFind: () => void;
}) {
  /* Reduced motion is not a slower morph, it is no morph. The engine is told
     to stop tracking shape, so a node arrives where it belongs instead of
     travelling there. */
  const morph = still ? { shape: false as const, bounce: 0, speed: 3 } : MORPH;
  /* The circle under the pointer, whose folded marks open out. */
  const [zoom, setZoom] = useState<string | null>(null);
  const [appearance, setAppearance] = useAppearance();
  const [touchId, flipTouchId] = useTouchId();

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
  const findStyle = !ready ? bead(box, layout) : { left: 22, top: box.h - 164, width: 40, height: 40, borderRadius: 20 };

  /* One reason, not one per row: all the unavailable rows are unavailable
     for the same reason, so it is said once, at the head of the menu. */
  const off = actions.find((a) => a.off)?.off ?? null;
  /* On the canvas the column keeps clear of the lowest circle, with its note. */
  const lowest = spine ? 0 : Math.max(...NAV.map((_, i) => { const seat = layout.seat(i, box); return seat.top + seat.size; }));
  const pitch = menuPitch(actions.length, box.h, lowest + MENU_CLEAR + (off ? 34 : 0));

  /* The note stands above the column, on the same left edge, so the goo holds
     it as part of the same body. */
  const whyStyle = () => {
    if (!ready || !menu) return { ...trigStyle, opacity: 0 };
    return {
      left: MENU.left, top: menuTop(0, actions.length, box.h, pitch) - 34,
      width: MENU.width, height: 28, borderRadius: 14, opacity: 1,
    };
  };

  const actStyle = (i: number) => {
    if (!ready || !menu) return { ...trigStyle, opacity: 0 };
    return {
      left: MENU.left, top: menuTop(i, actions.length, box.h, pitch),
      width: MENU.width, height: MENU.height, borderRadius: 17, opacity: 1,
    };
  };

  /* Opened, the first row takes the focus, the way a menu opened from the
     keyboard does. Closed from a row, the focus goes back to the button first,
     because the row is about to fold into it. A press anywhere else closes the
     column and leaves the focus where the press put it. */
  const trig = useRef<HTMLButtonElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const shut = () => { trig.current?.focus({ preventScroll: true }); onMenu(false); };
  useEffect(() => {
    if (!menu) return undefined;
    column.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
    /* The Appearance choices open beside the column, outside it, and belong to it. */
    const beside = (hit: EventTarget | null) => hit instanceof Element && hit.closest(".appearance-list") !== null;
    const away = (event: PointerEvent) => {
      const hit = event.target as Node;
      if (!column.current?.contains(hit) && !trig.current?.contains(hit) && !beside(event.target)) onMenu(false);
    };
    /* Escape closes it from wherever the focus is, the button that opened it included. */
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !beside(event.target)) { event.stopPropagation(); shut(); } };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", escape); };
  }, [menu]);

  /* Each item wrapper is an inline block with a transform, so it is the box its
     node is placed in. On a line of text those boxes sat on the baseline, 15px
     under the canvas top. A flex row puts every one of them at the corner. */
  return (
    <>
    {/* Behind the open column the page goes under a dense tint of glass, so
        the rows read over a busy list without a solid sheet coming between
        them and the goo they grow out of. It sits under the goo and over the
        page, and a press on it is a press away from the menu. */}
    <div className={`menu-scrim${menu ? " on" : ""}`} aria-hidden="true" />
    <Liquid
      style={{ position: "absolute", inset: 0, zIndex: 2, pointerEvents: "none", display: "flex" }}
      blur={13} contrast={19} fill="var(--liquid)" shadow={shadow} filterPadding={56}
    >
      <Liquid.Item morph={morph}>
        {/* The mark is the way back to Home from anywhere, so it answers the
            keyboard the same as the mouse. */}
        <button
          type="button"
          className="node core" style={coreStyle} onClick={onCore} title="Connect" aria-label="Home"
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
              onMouseEnter={() => { setZoom(nav.key); setHover(nav.key); }}
              onMouseLeave={() => { setZoom(null); setHover(null); }}
              title={`${nav.label} · ${count}`}
              aria-label={`${nav.label}, ${count}`}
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
                  <Cluster all={face.all} cap={face.cap} expanded={zoom === nav.key} shadow={shadow} still={still} />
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

      <Liquid.Item morph={morph}>
        <button
          className={`node trig usage on-liquid${usage ? " on" : ""}`}
          style={usageStyle}
          onClick={() => { if (usage) onFold(); else onUsage(); }}
          aria-label="Usage" title="Usage"
        >{ICONS.usage}</button>
      </Liquid.Item>
      <Liquid.Item morph={morph}>
        <button className="node trig usage on-liquid" style={findStyle} onClick={onFind} aria-label="Search" title="Search (/ or Cmd+K)">{ICONS.find}</button>
      </Liquid.Item>

      {/* Why some rows cannot be used, written once, where they are. A
          natively disabled row takes no focus, so keyboard and screen reader
          users would meet dead rows and no reason. The rows say they are
          unavailable and stay reachable, and this line is what they point at. */}
      {off ? (
        <Liquid.Item morph={morph}>
          <p
            className="node act-why on-liquid" id={OFF_NOTE} role="note"
            aria-hidden={menu ? undefined : true} style={whyStyle()}
          >{off}</p>
        </Liquid.Item>
      ) : null}

      {/* The rows grow out of the button as one column of pills. Closed, they
          sit inside it at no opacity and take neither a press nor the focus. */}
      <div
        ref={column} id={MENU_ID} style={{ display: "contents" }}
        role={menu ? "menu" : undefined} aria-label={menu ? "Connect menu" : undefined}
        inert={!menu} onKeyDown={(e) => menuKeys(e, shut)}
      >
        {actions.map((action, i) => action.appearance ? (
          <Liquid.Item key={action.label} morph={morph}>
            <Menu modal={false}>
              <MenuTrigger asChild>
                <button
                  type="button" role="menuitem" tabIndex={-1}
                  className="node act on-liquid" style={actStyle(i)}
                  onKeyDown={(e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") e.preventDefault(); }}
                >
                  <span className="act-face">{ICONS[action.icon]}<span>{action.label}</span><span className="act-value">{word(appearance)}</span></span>
                </button>
              </MenuTrigger>
              <MenuContent className="appearance-list" side="right" align="end" aria-label="Appearance">
                <MenuRadioGroup value={appearance} onValueChange={(value) => setAppearance(APPEARANCES.find((choice) => choice === value) ?? "auto")}>
                  {APPEARANCES.map((choice) => <MenuRadioItem key={choice} value={choice}>{word(choice)}</MenuRadioItem>)}
                </MenuRadioGroup>
              </MenuContent>
            </Menu>
          </Liquid.Item>
        ) : (
          <Liquid.Item key={action.label} morph={morph}>
            <button
              type="button" role="menuitem" tabIndex={-1}
              className={`node act on-liquid${action.danger ? " danger" : ""}${action.off ? " out" : ""}`}
              style={actStyle(i)}
              aria-disabled={action.off ? true : undefined}
              aria-describedby={action.off ? OFF_NOTE : undefined}
              aria-label={action.touchId && touchId !== undefined ? `${action.label}: ${touchId ? "On" : "Off"}` : undefined}
              onClick={() => { if (action.touchId && !action.off) { flipTouchId(); return; } if (!action.off) shut(); onAction(action); }}
            >
              <span className="act-face">{ICONS[action.icon]}<span>{action.touchId ? "Touch ID" : action.label}</span>{action.touchId && touchId !== undefined ? <span className="act-value">{touchId ? "On" : "Off"}</span> : null}</span>
            </button>
          </Liquid.Item>
        ))}
      </div>

      <Liquid.Item morph={morph}>
        <button
          ref={trig} type="button"
          className="node trig on-liquid" style={trigStyle} onClick={() => onMenu(!menu)}
          onKeyDown={(e) => { if (!menu && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); onMenu(true); } }}
          aria-haspopup="menu" aria-expanded={menu} aria-controls={menu ? MENU_ID : undefined}
          aria-label={menu ? "Close the Connect menu" : "Connect menu"}
          title={menu ? "Close the Connect menu" : "Connect menu: account, activity and updates"}
        >
          {menu ? ICONS.close : ICONS.dots}
        </button>
      </Liquid.Item>
    </Liquid>
    </>
  );
}
