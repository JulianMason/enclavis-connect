import { useEffect, useMemo, useRef, useState } from "react";
import { countOf, dropKeyIn, findThing, homeKeyIn, leaveWord, listOf, marksOf, offerIn, rotateIn, ruleIn, turnIn } from "../data/world";
import { titleOf, underOf } from "../data/links";
import { LinkList, ThingRow } from "./LinkList";
import { CUSTOM, MODEL_AISLES, PROVIDERS } from "../data/places";
import { commas } from "../data/say";
import { askAttends, askById } from "../data/asks";
import { orderWants, worldFor, worriesOf } from "../data/stages";
import { RANGES, type Range } from "../data/usage";
import { trailOf } from "../data/ways";
import { addConnectionFlow, askedOf, shopFor, type Shop } from "../flows/add-connection";
import { addModelFlow } from "../flows/add-model";
import { approveFlow } from "../flows/approve";
import { agentDeed, pickBenchFlow } from "../flows/agent-manage";
import { attachAgentFlow, attachHeldFlow, installAgentFlow } from "../flows/attach-agent";
import { enableNamedFlow, enableSkillFlow } from "../flows/enable-skill";
import { skillDeed } from "../flows/skill-manage";
import { installPackageFlow, packFileFlow, packLinkFlow } from "../flows/install-package";
import { packDeed, packRecoverFlow, packUpdateFlow } from "../flows/package-manage";
import { lifecycleFlow, limitTo, menuFor, type Action } from "../flows/lifecycle";
import { doctorFlow, recoverFlow } from "../flows/recover";
import { deedsForGroup, deedsForOption } from "./connect-deeds";
import { updateFlow } from "../flows/update";
import { selfOf, troubleOf, type Self } from "../data/connect";
import { leaveFlow } from "../flows/field";
import type { Flow, Option, PickStep, Running, Values } from "../flows/types";
import { SECTION_KEYS } from "../data/types";
import type { Attend, Health, Rule, SectionKey, Spot, Stage, Thing, Turn, World } from "../data/types";
import { AccountDoor } from "./AccountDoor";
import type { RoomWakeCommit } from "./account-live";
import { accountWorry, moodOf, signedOf, type AccountMood, type Who } from "../data/enclavis";
import { AgentList } from "./AgentList";
import { SkillList } from "./SkillList";
import { PackageList } from "./PackageList";
import type { PackageCatalogueItem } from "./PackageList";
import { Attention } from "./Attention";
import { Bell } from "./Bell";
import { Browse } from "./Browse";
import type { Deed } from "./Deeds";
import { PlaceStrip } from "./PlaceStrip";
import { Diagnostics } from "./Diagnostics";
import { FlowPanel } from "./FlowPanel";
import { type Box, coreY, cx, type Layout, NAV, PAGE_MAX, PAGE_WIDE, RAIL, sectionOf } from "./geometry";
import { Home } from "./Home";
import { ICONS } from "./icons";
import { Mark } from "./Mark";
import { ModelList } from "./ModelList";
import { HITS, type Place } from "./nav";
import { Sheet } from "./Sheet";
import { Spine } from "./Spine";
import { useHold } from "./nav";
import { ThingPanel } from "./ThingPanel";
import { Usage } from "./Usage";
import { ProductionUsage } from "./ProductionUsage";
import type { ProductIntent } from "../product-control";
import type { EnclavisAccountSnapshotV1, UsageRangeV1, UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { useProductionIntents } from "./useProductionIntents";
const TABS: { key: SectionKey; label: string }[] = [
  { key: "connections", label: "Apps & data" },
  { key: "skills", label: "Skills" },
  { key: "packages", label: "Packages" },
];
const MODEL_TABS: { key: "providers" | "models"; label: string }[] = [
  { key: "providers", label: "Providers" },
  { key: "models", label: "Models" },
];
export function Connect({ shadow, run, ready, stage, layout, box, still, onHealth, onStart, projectionWorld, readOnly = false, accountWho, accountSnapshot, accountNote, usageSnapshot, onUsageRange, onUsageExport, packageSources, packageSourceFailure, onSignInAction, onSignOutAction, onRoomWakeAction, onProductIntent, desktop = false, productionSelf, onDiagnosticsExport, seek = 0 }: {
  shadow: string;
  run: number;
  ready: boolean;
  stage: Stage;
  layout: Layout;
  box: Box;
  still: boolean;
  onHealth: (health: Health) => void;
  onStart: () => void;
  projectionWorld?: World;
  readOnly?: boolean;
  accountWho?: Who | null;
  accountSnapshot?: EnclavisAccountSnapshotV1;
  usageSnapshot?: UsageSnapshotV1;
  onUsageRange?: (from: string, to: string) => Promise<UsageRangeV1>;
  onUsageExport?: (name: string, body: string, mediaType: "text/csv" | "application/json") => Promise<"saved" | "cancelled">;
  packageSources?: readonly PackageCatalogueItem[];
  packageSourceFailure?: string | null;
  accountNote?: string | null;
  onSignInAction?: () => void;
  onSignOutAction?: () => void;
  onRoomWakeAction?: RoomWakeCommit;
  onProductIntent?: (intent: ProductIntent) => void;
  desktop?: boolean;
  productionSelf?: Self;
  onDiagnosticsExport?: () => void;
  /** Changes each time the bar's Needs attention is pressed. */
  seek?: number;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [tab, setTab] = useState<SectionKey>("connections");
  const [mTab, setMTab] = useState<"providers" | "models">("providers");
  const [shop, setShop] = useState<Shop | null>(null);
  const [noShop, setNoShop] = useState(false);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [range, setRange] = useState<Range>(RANGES[2]!);
  const [fan, setFan] = useState(false);
  const [world, setWorld] = useState<World>(() => projectionWorld ?? worldFor(stage));
  const [mood, setMood] = useState<AccountMood>(() => moodOf(stage.signed, stage.account));
  const signed = signedOf(mood);
  const [flow, setFlow] = useState<Running | null>(null);
  const [deep, setDeep] = useState<string | null>(null);
  const isOpen = open !== null;
  const spine = isOpen || !!flow;
  const usage = open === "usage";
  const account = open === "account";
  const doctor = open === "diagnostics";
  const worries = open === "attention";
  const wants = orderWants([...askAttends(world), ...worriesOf(stage), ...accountWorry(mood, world)]);
  const loose = usage || account || doctor || worries;
  const index = NAV.findIndex((n) => n.key === open);
  const section = sectionOf(open);
  const body = world[section.key];
  useEffect(() => {
    if (detail !== null || open === "connections") return;
    if (!TABS.some((t) => t.key === open)) return;
    setTab(open as SectionKey);
    setOpen("connections");
  }, [open, detail]);
  const thing = detail && !loose ? findThing(world, section.key, detail) : null;
  const trail = thing && !readOnly ? trailOf(section.key, thing, stage.usage) : undefined;
  useEffect(() => {
    setWorld(projectionWorld ?? worldFor(stage));
    setMood(moodOf(stage.signed, stage.account));
  }, [stage, projectionWorld]);
  useEffect(() => {
    setOpen(stage.shows?.key ?? stage.opens ?? null);
    setDetail(stage.shows?.name ?? null); setSpot(null); returnFocus.current = null; setFlow(null);
    setMenu(false); setZoom(null); setPast([]); setFuture([]);
    if (stage.removing) {
      const built = lifecycleFlow("Remove Connect", { as: stage.removing });
      setFlow({ step: 0, ...built, value: {} });
    }
  }, [stage.key]);
  const [past, setPast] = useState<Place[]>([]);
  const [future, setFuture] = useState<Place[]>([]);
  const land = (p: Place) => { setOpen(p.open); setDetail(p.detail); setSpot(p.spot); };
  const here = (): Place => ({ open, detail, spot });
  const shut = () => { setMenu(false); setZoom(null); setFlow(null); };
  const go = (place: Place) => {
    shut();
    setPast((p) => [...p.slice(-39), here()]);
    setFuture([]);
    land(place);
  };
  const back = () => {
    const last = past[past.length - 1];
    if (!last) return;
    shut();
    setFuture((f) => [...f.slice(-39), here()]);
    land(last);
    setPast(past.slice(0, -1));
  };
  const ahead = () => {
    const next = future[future.length - 1];
    if (!next) return;
    shut();
    setPast((p) => [...p.slice(-39), here()]);
    land(next);
    setFuture(future.slice(0, -1));
  };
  const openThing = (key: SectionKey, name: string) => go({ open: key, detail: name, spot: null });
  const openList = (key: string) => go({ open: key, detail: null, spot: null });
  const [sheet, setSheet] = useState(false);
  const offerModel = (name: string, offer: string[] | "all" | null) => setWorld((w) => offerIn(w, name, offer));
  const homeKey = (name: string, tail: string) => setWorld((w) => homeKeyIn(w, name, tail));
  const setTurn = (name: string, turn: Turn) => setWorld((w) => turnIn(w, name, turn));
  const rotateKey = (name: string) => setWorld((w) => rotateIn(w, name));
  const dropKey = (name: string, tail: string) => setWorld((w) => dropKeyIn(w, name, tail));
  const setRule = (name: string, area: string, act: string | null, rule: Rule) =>
    setWorld((w) => ruleIn(w, name, area, act, rule));
  const openUsage = (goes: Spot) => { setFan(false); go({ open: "usage", detail: null, spot: goes }); };
  const holdFan = useHold(setFan);
  const wantsShop = open === "connections" && tab === "connections" && (!detail || sheet);
  const wantsPlaces = open === "models" && mTab === "providers" && (!detail || sheet);
  const held = listOf(world, "connections").map((r) => `${r.name}${r.idle ? "?" : ""}`).join("|");
  const stocked = useRef<string | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!wantsShop || stocked.current === held) return;
    let live = true;
    stocked.current = held;
    setNoShop(false);
    void shopFor(world).then(
      (got) => { if (live) setShop(got); },
      () => { if (live) setNoShop(true); },
    );
    return () => { live = false; };
  }, [wantsShop, held, world]);
  const mine = listOf(world, "connections").filter((r) => !r.idle)
    .map((r) => ({
      ...r,
      got: true,
      show: titleOf(r),
      note: r.state,
      said: underOf(r),
    }));
  const stock = useMemo(() => {
    if (!shop) return [];
    const got = new Set(mine.map((r) => r.name));
    return shop.options.filter((o) => !got.has(o.name));
  }, [shop, held]);
  const places = marksOf(world, "models")
    .map((p) => ({ ...p, got: true, note: p.state, said: p.meta || p.state }));
  const allPlaces = useMemo(() => {
    const got = new Map(places.map((p) => [p.name, p]));
    const shop = PROVIDERS
      .filter((p) => p.name !== CUSTOM.name)
      .map((p) => {
        const mine = got.get(p.name);
        return mine
          ? { ...p, ...mine, aisle: p.aisle }
          : { ...p, said: p.found ? `${p.note} · ${p.found} models` : p.note };
      });
    const own = places.filter((p) => !PROVIDERS.some((s) => s.name === p.name));
    return [...own, ...shop] as unknown as Option[];
  }, [places.map((p) => `${p.name}:${p.state}`).join("|")]);
  const placeShelves = MODEL_AISLES;
  const deedsOnPlace = (name: string): Deed[] | null => {
    const held = findThing(world, "models", name);
    if (!held) return null;
    return [
      { name: "Manage", run: () => openSheet(name) },
      {
        name: leaveWord(world, "models", held), danger: true,
        run: () => { setSheet(true); start(leaveFlow(world, "models", held)); },
      },
    ];
  };
  const { productionAdd, modelIntent, toolIntent, connectionControl, agentControl, accessIntent, openWorkbench } =
    useProductionIntents({ world, readOnly, desktop, onProductIntent });
  const packageAction = (thing: Thing, command: "enable" | "disable" | "update" | "recover" | "uninstall") => {
    const control = thing.packageControl;
    if (readOnly && control) onProductIntent?.({ kind: "package_action", command, packageId: control.packageId, revision: control.revision, label: control.label ?? thing.name, license: control.license, source: control.source });
  };
  const selectModel = (thing: Thing) => {
    const control = thing.modelControl;
    if (readOnly && control) onProductIntent?.({ kind: "select_model", authorityId: control.authorityId, connectionId: control.connectionId, connectionGeneration: control.connectionGeneration, modelKey: control.operationKey, label: thing.name });
  };
  const addPlace = (o: Option) => {
    if (readOnly) { onProductIntent?.(modelIntent(o)); return; }
    setMenu(false);
    setZoom(null);
    setSheet(true);
    const built = addModelFlow(world, stage.check);
    const first = built.steps[0] as PickStep;
    setFlow({
      ...built,
      steps: [...built.steps.slice(0, 1), ...(first.then ? first.then(o) : []), ...built.steps.slice(1)],
      step: 1,
      value: { provider: o },
    });
  };
  const addFlow = (key: SectionKey): Flow | Promise<Flow> =>
    key === "models" ? addModelFlow(world, stage.check)
      : key === "connections" ? addConnectionFlow(world)
        : key === "agents" ? attachAgentFlow(world, stage.agent, !!stage.limited)
          : key === "skills" ? enableSkillFlow(world, stage.skill, !!stage.limited)
            : installPackageFlow(world);
  const menuActions = menuFor(stage.health, signed, stage.who).filter((action) => !readOnly || action.run !== "Remove Connect");
  const actions = readOnly && !desktop
    ? menuActions.map((action) => action.host ? { ...action, off: "Available in Connect Desktop." } : action)
    : limitTo(menuActions, !readOnly && !!stage.limited);
  const onAttend = (item: Attend) => {
    if (readOnly && item.controlApproval) { onProductIntent?.({ kind: "resume_approval", ...item.controlApproval }); return; }
    if (readOnly && item.controlAction === "workbench_update") { onProductIntent?.(desktop ? { kind: "workbench_update", operation: item.controlOperation, targetVersion: item.controlTargetVersion } : { kind: "workbench_update", operation: item.controlOperation, targetVersion: item.controlTargetVersion, unavailableReason: "Installing or updating the Workbench needs Connect Desktop." }); return; }
    const ask = askById(world, item.id);
    if (ask) { start(approveFlow(world, ask)); return; }
    if (item.to?.open === "update") { start(updateFlow(stage)); return; }
    if (item.to) go({ open: item.to.open, detail: item.to.detail ?? null, spot: null });
  };
  useEffect(() => {
    if (!seek) return;
    const item = wants.find((want) => want.id === "daemon") ?? (wants.length === 1 ? wants[0] : undefined);
    if (item) onAttend(item); else openList("attention");
  }, [seek]);
  const recover = (run: string | undefined) => {
    if (!run) return;
    if (run === "start") { onStart(); return; }
    const built = recoverFlow(run);
    if (built) start(built);
  };
  const start = (built: Flow | Promise<Flow>) => {
    if (readOnly) return;
    returnFocus.current = document.activeElement as HTMLElement | null;
    setMenu(false);
    setZoom(null);
    void Promise.resolve(built).then((flow) => setFlow({ step: 0, ...flow, value: { ...flow.seed } }));
  };
  const getAgent = (o: Option) => {
    if (readOnly) {
      onProductIntent?.({ kind: "agent_action", command: "attach", agentId: "", label: o.name, unavailableReason: `Install ${o.name} on this Mac first. Then Connect can attach it.` });
      return;
    }
    setMenu(false);
    setZoom(null);
    const built = attachAgentFlow(world, stage.agent, !!stage.limited);
    const first = built.steps[0] as PickStep;
    setFlow({
      ...built,
      steps: [...built.steps.slice(0, 1), ...(first.then ? first.then(o) : []), ...built.steps.slice(1)],
      step: 1,
      value: { agent: o },
    });
  };
  const addService = (o: Option) => {
    if (readOnly) { onProductIntent?.(toolIntent(o)); return; }
    setMenu(false);
    setZoom(null);
    setSheet(true);
    void Promise.resolve(addConnectionFlow(world)).then((built) => setFlow({
      ...built,
      steps: [...built.steps.slice(0, 1), ...askedOf(o, undefined, world), ...built.steps.slice(1)],
      step: 1,
      value: { what: o },
    }));
  };
  const openSheet = (name: string) => { setDetail(name); setSheet(true); };
  const shutSheet = () => { setSheet(false); setFlow(null); setDetail(null); };
  const fromSheet = (run: () => void) => { setSheet(false); setFlow(null); run(); };
  const hands = { world, openSheet, holdSheet: () => setSheet(true), start };
  const deedsFor = (o: Option) => readOnly
    ? (o.got ? [{ name: "Manage", run: () => openSheet(o.name) }] : null)
    : deedsForOption(hands, o);
  const forGroup = (head: string, rows: Thing[]) => readOnly ? [] : deedsForGroup(hands, head, rows);
  const runAction = (action: Action) => {
    if (action.off) return;
    if (action.go) { openList(action.go); return; }
    if (readOnly && (action.start || action.run === "Stop Connect" || action.run === "Restart Connect")) {
      const lifecycle = action.start ? "start" : action.run === "Stop Connect" ? "stop" : "restart";
      setMenu(false);
      onProductIntent?.({ kind: "lifecycle", action: lifecycle, ...(!desktop ? { unavailableReason: "Open Connect on your Mac to do this." } : {}) });
      return;
    }
    if (action.start) { setMenu(false); onStart(); return; }
    if (action.run) start(lifecycleFlow(action.run, { fails: stage.restartFails }));
  };
  const quitFlow = (done: Running) => {
    if (done.becomes) onHealth(done.becomes);
    setFlow(null);
  };
  const endFlow = (done: Running, value: Values) => {
    if (done.becomes) onHealth(done.becomes);
    const landing = done.end ? done.end(world, value) : null;
    if (landing?.signs) setMood(landing.signs);
    if (landing) {
      setWorld(landing.world);
      if (!sheet) {
        if (landing.land !== undefined) setDetail(landing.land);
        const holds = typeof landing.land === "string"
          ? SECTION_KEYS.find((k) => findThing(landing.world, k, landing.land as string))
          : undefined;
        const into = done.section || holds;
        if (into) setOpen(into);
      }
    }
    setFlow(null);
    if (!sheet) return;
    const land = landing?.land;
    const stay = typeof land === "string" && detail !== null
      && !!findThing(landing!.world, section.key, land);
    if (stay) setDetail(land);
    else { setSheet(false); setDetail(null); }
  };
  const outFlow = () => {
    if (!flow) return;
    if (flow.step > 0) setFlow({ ...flow, step: flow.step - 1 });
    else setFlow(null);
  };
  useEffect(() => {
    if (!flow) { returnFocus.current?.focus(); returnFocus.current = null; }
  }, [flow]);
  const stepBack = () => { if (flow) outFlow(); else back(); };
  const stepOn = () => { if (!flow) ahead(); };
  const canBack = !!flow || past.length > 0;
  const canOn = !flow && future.length > 0;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(false);
        if (flow) { outFlow(); return; }
        if (past.length) { back(); return; }
        if (spot) { setSpot(null); return; }
        if (detail) setDetail(null); else setOpen(null);
        return;
      }
      const typing = event.target instanceof HTMLElement && event.target.closest("input,textarea,select,[contenteditable]");
      const hit = HITS[event.key];
      if (hit && !typing && !event.metaKey && !event.ctrlKey && !event.altKey && !document.querySelector("[aria-modal=true]")) openList(hit);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const ways = useRef({ back: stepBack, ahead: stepOn });
  ways.current = { back: stepBack, ahead: stepOn };
  useEffect(() => {
    let sum = 0;
    let deaf = false;
    let rest: ReturnType<typeof setTimeout> | null = null;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      event.preventDefault();
      if (rest) clearTimeout(rest);
      rest = setTimeout(() => { sum = 0; deaf = false; }, 260);
      if (deaf) return;
      sum += event.deltaX;
      if (sum < -70) { deaf = true; sum = 0; ways.current.back(); }
      else if (sum > 70) { deaf = true; sum = 0; ways.current.ahead(); }
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => { window.removeEventListener("wheel", onWheel); if (rest) clearTimeout(rest); };
  }, []);
  const markSize = spine ? 34 : 74;
  const markPos = spine ? { left: 25, top: 25 } : { left: cx(box) - markSize / 2, top: coreY(box, layout) - markSize / 2 };
  const wordStyle = spine
    ? { left: RAIL + 32, top: 31, fontSize: 11, transform: "translateX(0)" }
    : { left: cx(box), top: coreY(box, layout) + 62, fontSize: 16, transform: "translateX(-50%)" };
  return (
    <div className="canvas" style={{ width: box.w, height: box.h }}>
      <Spine
        world={world} shadow={shadow} ready={ready} spine={spine}
        layout={layout} box={box} still={still} stale={!!stage.stale}
        open={open} detail={detail} flow={!!flow} usage={usage} index={index}
        menu={menu} actions={actions} fan={fan} holdFan={holdFan} setHover={setHover}
        onCore={() => { setMenu(false); setFlow(null); setDetail(null); setOpen(null); }}
        onList={openList}
        onFold={() => { setMenu(false); setOpen(null); }}
        onUsage={() => { setFan(false); openList("usage"); }}
        onLens={(key) => openUsage({ kind: "lens", key: key as SectionKey, name: key })}
        onMenu={() => setMenu(!menu)}
        onAction={runAction}
      />
      <div
        style={{
          position: "absolute", zIndex: 3, pointerEvents: "none",
          left: markPos.left, top: markPos.top,
          transition: "left var(--move) var(--ease), top var(--move) var(--ease)",
        }}
      >
        <Mark size={markSize} run={run} />
      </div>
      <span className={`wordmark${spine ? " left" : ""}`} style={{ ...wordStyle, opacity: ready && !spine ? 1 : 0 }} aria-hidden={spine || undefined}>
        <span className="wm-name">Enclavis</span>
        <span className="wm-sub">Connect</span>
      </span>
      <div className="crown" style={{ opacity: ready ? 1 : 0 }}>
        <Bell list={wants} open={worries} onOpen={() => openList("attention")} />
      </div>
      <Home
        world={world} layout={layout} box={box} stage={stage} wants={wants}
        shown={ready && !spine && !menu} still={still} shadow={shadow}
        zoom={spine ? null : zoom} hover={hover}
        setZoom={setZoom} setHover={setHover}
        onThing={openThing} onList={openList}
        onAct={(key) => {
          if (key === "models" || key === "connections") {
            if (productionAdd(key)) return;
          }
          if (key === "agents" && readOnly) { openList("agents"); return; }
          if ((key === "skills" || key === "packages") && readOnly) { openList(key); return; }
          start(addFlow(key));
        }}
        onAttend={onAttend}
        onStart={onStart}
        onUpdate={() => start(updateFlow(stage))}
        onBench={() => { setMenu(false); setZoom(null); if (readOnly) openWorkbench(); else start(pickBenchFlow(world, stage.agent, !!stage.limited)); }}
      />
      <div
        inert={!spine}
        className={`body ${spine ? "in" : "out"}`}
        style={{
          left: RAIL + 32, top: 103,
          width: Math.min(box.w - RAIL - 84, wantsShop || wantsPlaces ? PAGE_WIDE : PAGE_MAX),
          height: box.h - 129, zIndex: 1,
        }}
      >
        {canBack ? <button className="back" title="Back" onClick={stepBack}>{ICONS.back}</button> : null}
        {canOn ? <button className="back on" title="Forward" onClick={stepOn}>{ICONS.twist}</button> : null}
        {flow && !sheet ? (
          <FlowPanel flow={flow} onSet={setFlow} onOut={outFlow} onShut={() => setFlow(null)} onQuit={quitFlow} onEnd={endFlow}
            onGo={(key) => start(addFlow(key as SectionKey))} shadow={shadow} />
        ) : account ? (
          <AccountDoor
            mood={mood} world={world} setMood={setMood} setWorld={setWorld} start={start}
            who={accountWho} account={accountSnapshot} note={accountNote}
            onSignInAction={onSignInAction}
            onSignOutAction={onSignOutAction}
            onRoomWakeAction={onRoomWakeAction}
            onThing={(key, name) => go({ open: key, detail: name, spot: null })}
          />
        ) : worries ? (
          <div className="panel" key="attention">
            <div className="body-top"><h3>Needs you<span className="count num">{wants.length}</span></h3></div>
            <Attention list={wants} onGo={onAttend} still={still} all />
          </div>
        ) : doctor ? (
          <Diagnostics
            self={productionSelf ?? selfOf(stage, !!stage.limited)}
            trouble={troubleOf(stage)}
            limited={readOnly ? !desktop : !!stage.limited}
            onExport={() => readOnly ? onDiagnosticsExport?.() : start(doctorFlow(stage.doctorFail))}
            onAct={recover}
          />
        ) : usage ? (
          usageSnapshot ? <ProductionUsage usage={usageSnapshot} stopped={stage.health === "Stopped"} offline={!!stage.offline} onRange={onUsageRange} onExport={onUsageExport} /> : <Usage
            spot={spot} setSpot={(s) => (s ? openUsage(s) : setSpot(null))}
            range={range} setRange={setRange}
            shadow={shadow} mood={stage.usage}
            stopped={stage.health === "Stopped"} offline={!!stage.offline}
            failExport={!!stage.exportFail}
            onSettings={openThing}
            start={start}
          />
        ) : thing && !sheet ? (
          <ThingPanel
            world={world} section={section} thing={thing} trail={trail} shadow={shadow}
            deep={deep} setDeep={setDeep} mood={stage.agent} skillMood={stage.skill} limited={!!stage.limited}
            onList={() => openList(section.key)}
            onModel={(name) => openThing("models", name)}
            onOffer={offerModel} onDropKey={dropKey}
            onHomeKey={homeKey} onTurn={setTurn} onRotate={rotateKey} onRule={(name, area, act, rule) => { const target = findThing(world, "connections", name); if (readOnly && target?.accessControl) accessIntent?.(target.accessControl); else setRule(name, area, act, rule); }}
            onUsage={openUsage} start={start} onConnectionIntent={connectionControl}
            onAgentAction={agentControl} onAccessIntent={accessIntent}
            onPackageAction={packageAction}
            onSelectModel={selectModel}
            usageSnapshot={usageSnapshot}
            onWorkbench={readOnly ? openWorkbench : undefined}
          />
        ) : (
          <div className="panel" key={`l:${section.key}`}>
            <div className="body-top">
              <h3>{section.key === "connections" || section.key === "models" || section.key === "agents"
                ? section.label
                : <>{section.label}<span className="count num">{countOf(world, section.key)}</span></>}</h3>
              {section.key === "connections" || section.key === "models"
                || section.key === "agents" ? null : (
                <button
                  className="add"
                  onClick={() => start(addFlow(section.key))}
                >{body.add}</button>
              )}
            </div>
            {section.key === "models" ? (
              <div className="tabs" role="tablist" aria-label="Models">
                {MODEL_TABS.map(({ key, label }) => (
                  <button
                    key={key}
                    role="tab"
                    aria-selected={mTab === key}
                    className={`tab${mTab === key ? " on" : ""}`}
                    onClick={() => setMTab(key)}
                  >
                    {label}
                    <span className="count num">
                      {key === "providers" ? places.length : listOf(world, "models").length}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
            {section.key === "connections" ? (
              <div className="tabs" role="tablist" aria-label="Connections">
                {TABS.map(({ key, label }) => (
                  <button
                    key={key}
                    role="tab"
                    aria-selected={tab === key}
                    className={`tab${tab === key ? " on" : ""}`}
                    onClick={() => setTab(key)}
                  >
                    {label}<span className="count num">{countOf(world, key)}</span>
                  </button>
                ))}
                {tab === "connections" || readOnly ? null : (
                  <button className="add quiet" onClick={() => start(addFlow(tab))}>{world[tab].add}</button>
                )}
              </div>
            ) : null}
            {section.key === "models" ? (
              mTab === "providers" ? (
                <Browse
                  key="places"
                  options={allPlaces}
                  shelves={placeShelves}
                  seat={`Search ${commas(allPlaces.length)} providers`}
                  tail={[CUSTOM as unknown as Option]}
                  wide={true}
                  act="Add"
                  menuFor={(o) => (o.got ? deedsOnPlace(o.name) : null)}
                  onPick={(o) => (o.got ? openSheet(o.name) : addPlace(o))}
                  head={<PlaceStrip list={places} deedsFor={deedsOnPlace} onOpen={openSheet} />}
                />
              ) : (
                <ModelList
                  key="models"
                  world={world}
                  onModel={(name) => openThing("models", name)}
                  onOffer={offerModel}
                  onSelectModel={readOnly ? selectModel : undefined}
                />
              )
            ) : section.key === "connections" ? (
              tab === "connections" ? (
                <Browse
                  key="shop"
                  options={[...mine, ...stock]}
                  shelves={shop ? shop.shelves : undefined}
                  seat={shop ? `Search ${commas(mine.length + stock.length)} services`
                    : noShop ? "Search your own. Reload for the catalogue"
                      : "Reading the catalogue"}
                  tail={shop ? shop.tail : undefined}
                  page={100} wide={true}
                  act="Add"
                  menuFor={deedsFor}
                  onPick={(o) => (o.got ? openSheet(o.name) : addService(o))}
                  head={mine.length ? (
                    <section className="shelf">
                      <div className="shelf-top">
                        <h4>Connected<span className="count num">{countOf(world, "connections")}</span></h4>
                      </div>
                      <LinkList list={listOf(world, "connections")} onOpen={openSheet} forGroup={forGroup} />
                    </section>
                  ) : null}
                />
              ) : tab === "skills" ? (
                <SkillList
                  world={world}
                  available={readOnly ? [] : undefined}
                  onImport={readOnly ? () => onProductIntent?.(desktop ? { kind: "skill_import" } : { kind: "skill_import", unavailableReason: "Importing a Skill folder needs Connect Desktop." }) : undefined}
                  onSkill={(name) => openThing("skills", name)}
                  onDeed={(row) => {
                    if (readOnly && row.packageControl) {
                      const command = row.state === "Update available" ? "update" : row.state === "Needs attention" ? "recover" : row.state === "Off" ? "enable" : "disable";
                      packageAction(row, command);
                      return;
                    }
                    const deed = skillDeed(world, row, stage.skill, (t) => enableNamedFlow(world, t.name, stage.skill));
                    if (deed) start(deed.flow());
                  }}
                  onAdd={(name) => start(enableNamedFlow(world, name, stage.skill))}
                />
              ) : tab === "packages" ? (
                <PackageList
                  world={world}
                  catalogue={readOnly ? packageSources ?? [] : undefined}
                  catalogueFailure={readOnly ? packageSourceFailure ?? undefined : undefined}
                  allowLocalSources={!readOnly}
                  onPack={(name) => openThing("packages", name)}
                  onDeed={(row) => {
                    if (readOnly && row.packageControl) {
                      const command = row.state === "Update available" ? "update" : row.state === "Needs attention" ? "recover" : row.state === "Disabled" ? "enable" : "disable";
                      packageAction(row, command);
                      return;
                    }
                    const deed = packDeed(row);
                    if (!deed) return;
                    if (deed.kind === "recover") start(packRecoverFlow(world, row));
                    else if (deed.kind === "update") start(packUpdateFlow(world, row));
                    else openThing("packages", row.name);
                  }}
                  onAdd={(name) => start(installPackageFlow(world, name))}
                  onCatalogue={(item) => {
                    if (!readOnly || item.install === undefined) return;
                    onProductIntent?.({ kind: "package_install", label: item.install.label, license: item.install.license, source: item.install.source, desiredState: "enabled" });
                  }}
                  onLink={() => start(packLinkFlow(world))}
                  onFile={() => start(packFileFlow(world))}
                />
              ) : listOf(world, tab).length === 0 ? (
                <p className="group-none">{world[tab].none}</p>
              ) : (
                <ul className="rows" key={tab}>
                  {listOf(world, tab).map((row) => (
                    <ThingRow key={row.name} row={row} on={() => openThing(tab, row.name)} />
                  ))}
                </ul>
              )
            ) : section.key === "agents" ? (
              <AgentList
                world={world}
                onAgent={(name) => openThing("agents", name)}
                onGet={getAgent}
                onImport={readOnly ? () => onProductIntent?.({ kind: "agent_import" }) : undefined}
                onDeed={(row) => {
                  if (readOnly) { agentControl?.(row); return; }
                  const deed = agentDeed(
                    row, stage.agent, (t) => installAgentFlow(world, t, stage.agent),
                    (t) => attachHeldFlow(world, t, stage.agent), !!stage.limited,
                  );
                  if (deed) start(deed.flow);
                }}
              />
            ) : (
              <ul className="rows">
                {listOf(world, section.key).map((row) => (
                  <ThingRow key={row.name} row={row} on={() => openThing(section.key, row.name)} />
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {sheet ? (
        <Sheet
          label={flow ? flow.title : detail || "Connection"}
          onBack={flow && flow.step > 0 ? outFlow : undefined}
          onClose={shutSheet}
        >
          {flow ? (
            <FlowPanel flow={flow} onSet={setFlow} onOut={outFlow} onShut={() => setFlow(null)} onQuit={quitFlow} onEnd={endFlow}
            onGo={(key) => start(addFlow(key as SectionKey))} shadow={shadow} />
          ) : thing ? (
            <ThingPanel
              world={world} section={section} thing={thing} trail={trail} shadow={shadow}
              deep={deep} setDeep={setDeep} mood={stage.agent} skillMood={stage.skill} limited={!!stage.limited}
              onList={shutSheet}
              onModel={(name) => fromSheet(() => openThing("models", name))}
              onOffer={offerModel} onDropKey={dropKey}
              onHomeKey={homeKey} onTurn={setTurn} onRotate={rotateKey} onRule={(name, area, act, rule) => { const target = findThing(world, "connections", name); if (readOnly && target?.accessControl) accessIntent?.(target.accessControl); else setRule(name, area, act, rule); }}
              onUsage={(goes) => fromSheet(() => openUsage(goes))}
              start={start} onConnectionIntent={connectionControl}
              onAgentAction={agentControl} onAccessIntent={accessIntent}
              onPackageAction={packageAction}
              onSelectModel={selectModel}
              usageSnapshot={usageSnapshot}
              onWorkbench={readOnly ? openWorkbench : undefined}
            />
          ) : null}
        </Sheet>
      ) : null}
      <p
        className={`hint${spine || menu || !ready || wants.length || stage.update || stage.progress !== undefined || stage.health === "Stopped" ? " fade-out" : ""}`}
        style={{ top: box.h - 26 }}
      >
        Click a circle to open it. Press Escape to come back.
      </p>
    </div>
  );
}
