import { useEffect, useMemo, useRef, useState } from "react";
import { useSonner } from "sonner";
import { countOf, dropKeyIn, findThing, homeKeyIn, leaveWord, listOf, offerIn, rotateIn, ruleIn, turnIn } from "../data/world";
import { titleOf, underOf } from "../data/links";
import { ConnectedShelf, ThingRow } from "./LinkList";
import { BrowserSetup } from "./BrowserSetup";
import { ModelsBody, type ModelTab } from "./ModelsBody";
import type { ModelSwitch } from "./ModelList";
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
import { agentWord } from "../data/agent-state";
import { enableNamedFlow, enableSkillFlow } from "../flows/enable-skill";
import { disableSkillFlow, skillDeed } from "../flows/skill-manage";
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
import type { AccountNote } from "./Account";
import { useDesktopLink, type RoomWakeCommit } from "./account-live";
import { accountWorry, moodOf, signedOf, type AccountMood, type Who } from "../data/enclavis";
import { AgentList } from "./AgentList";
import { SkillList } from "./SkillList";
import { PackageList } from "./PackageList";
import type { PackageCatalogueItem } from "./PackageList";
import { Attention } from "./Attention";
import { Bell } from "./Bell";
import { Browse } from "./Browse";
import type { Deed } from "./Deeds";
import { Diagnostics } from "./Diagnostics";
import { FlowPanel } from "./FlowPanel";
import { type Box, coreY, cx, type Layout, NAV, PAGE_MAX, PAGE_WIDE, RAIL, sectionOf } from "./geometry";
import { Home } from "./Home";
import { ICONS } from "./icons";
import { Mark } from "./Mark";
import { HITS, type Place } from "./nav";
import { Sheet } from "./Sheet";
import { Spine } from "./Spine";
import { Search } from "./Search";
import { ThingPanel } from "./ThingPanel";
import { Usage } from "./Usage";
import { ProductionUsage, type UsageQuery } from "./ProductionUsage";
import { usageFacesOf } from "./usage-faces";
import { recencyOf } from "./faces";
import { Activity, type ToolCallReader } from "./Activity";
import { BuiltTools, type BuiltToolControl } from "./BuiltTools";
import { Trust, type TrustControl } from "./Trust";
import { useNotices } from "./notices";
import type { ProductIntent } from "../product-control";
import type { EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import type { UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";
import { toolDoorOf, useProductionIntents } from "./useProductionIntents";
import { inApp } from "../product-control/plain";
import { packageCommand, packageMend } from "../product-control/package-truth";
const TABS: { key: SectionKey; label: string }[] = [
  { key: "connections", label: "Apps & data" },
  { key: "packages", label: "Packages" },
];
export function Connect({ shadow, run, ready, stage, layout, box, still, onHealth, onStart, projectionWorld, readOnly = false, accountWho, accountSnapshot, accountNote, usageSnapshot, onUsageQuery, onUsageExport, onToolCalls, builtTools, trust, packageSources, packageSourceFailure, onSignInAction, onCancelAction, onSignOutAction, onRoomWakeAction, onModelSwitch, onRefresh, onProductIntent, desktop = false, productionSelf, onDiagnosticsExport, seek = 0, onWatch }: {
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
  onUsageQuery?: UsageQuery;
  onUsageExport?: (name: string, body: string, mediaType: "text/csv" | "application/json") => Promise<"saved" | "cancelled">;
  onToolCalls?: ToolCallReader;
  builtTools?: BuiltToolControl;
  trust?: TrustControl;
  packageSources?: readonly PackageCatalogueItem[];
  packageSourceFailure?: string | null;
  accountNote?: AccountNote | null;
  onSignInAction?: () => void;
  onCancelAction?: () => void;
  onSignOutAction?: () => void;
  onRoomWakeAction?: RoomWakeCommit;
  /** Turns models on or off for agents, at once, then reads Connect again. */
  onModelSwitch?: (changes: ModelSwitch[]) => Promise<void>;
  /** Reads everything from the daemon again. */
  onRefresh?: () => Promise<void>;
  onProductIntent?: (intent: ProductIntent) => void;
  desktop?: boolean;
  productionSelf?: Self;
  onDiagnosticsExport?: () => void;
  /** Changes each time the bar's Needs attention is pressed. */
  seek?: number;
  /** Told whether a page that shows Skill copies, Skills or Packages, is open. */
  onWatch?: (page: "skills" | "packages" | null) => void;
}) {
  /* A toast sits in the bottom corner, where the hint line runs, so the hint steps aside while one shows. */
  const toasting = useSonner().toasts.length > 0;
  const [open, setOpen] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [finding, setFinding] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [tab, setTab] = useState<SectionKey>("connections");
  const [mTab, setMTab] = useState<ModelTab>("providers");
  const [shop, setShop] = useState<Shop | null>(null);
  const [noShop, setNoShop] = useState(false);
  const [showByHand, setShowByHand] = useState(false);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [range, setRange] = useState<Range>(RANGES[2]!);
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
  const activity = open === "activity";
  const built = open === "built";
  const trusting = open === "trust";
  const worries = open === "attention";
  /* With no skills yet, one way in leads: bring them from the harnesses on this Mac, or else add a folder. */
  const skillsLead = listOf(world, "skills").length ? undefined : (world.agents.rows ?? world.agents.marks).some((thing) => thing.agentControl?.installed) ? "import" : "folder";
  const wants = orderWants([...askAttends(world), ...worriesOf(stage), ...accountWorry(mood, world)]);
  const loose = usage || account || doctor || worries || activity || built || trusting;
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
  const watched = !isOpen || loose ? null : section.key === "skills" ? "skills" : section.key === "connections" && tab === "packages" ? "packages" : null;
  useEffect(() => { onWatch?.(watched); }, [watched, onWatch]);
  const trail = thing && !readOnly ? trailOf(section.key, thing, stage.usage) : undefined;
  useEffect(() => {
    setWorld(projectionWorld ?? worldFor(stage));
    setMood(moodOf(stage.signed, stage.account));
  }, [stage, projectionWorld]);
  useEffect(() => {
    setOpen(stage.shows?.key ?? stage.opens ?? null);
    setDetail(stage.shows?.name ?? null); setSpot(null); returnFocus.current = null; setFlow(null);
    setMenu(false); setPast([]); setFuture([]);
    if (stage.removing) {
      const built = lifecycleFlow("Remove Connect", { as: stage.removing });
      setFlow({ step: 0, ...built, value: {} });
    }
  }, [stage.key]);
  const [past, setPast] = useState<Place[]>([]);
  const [future, setFuture] = useState<Place[]>([]);
  const land = (p: Place) => { setOpen(p.open); setDetail(p.detail); setSpot(p.spot); };
  const here = (): Place => ({ open, detail, spot });
  const shut = () => { setMenu(false); setFlow(null); };
  /* What opened a page from Home, so coming back Home hands the keyboard back to it. */
  const homeOpener = useRef<HTMLElement | null>(null);
  const go = (place: Place) => {
    shut();
    if (place.open === open && place.detail === detail && place.spot === spot) return;
    if (open === null && place.open !== null) homeOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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
  useEffect(() => { const to = (event: Event) => go({ open: "trust", detail: (event as CustomEvent<string | null>).detail, spot: null }); window.addEventListener("connect-trust", to); return () => window.removeEventListener("connect-trust", to); });
  const linkedRun = useDesktopLink(accountSnapshot, open, (to) => go({ open: to, detail: null, spot: null }));
  const [sheet, setSheet] = useState(false);
  const offerModel = (name: string, offer: string[] | "all" | null) => setWorld((w) => offerIn(w, name, offer));
  const homeKey = (name: string, tail: string) => setWorld((w) => homeKeyIn(w, name, tail));
  const setTurn = (name: string, turn: Turn) => setWorld((w) => turnIn(w, name, turn));
  const rotateKey = (name: string) => setWorld((w) => rotateIn(w, name));
  const dropKey = (name: string, tail: string) => setWorld((w) => dropKeyIn(w, name, tail));
  const setRule = (name: string, area: string, act: string | null, rule: Rule) =>
    setWorld((w) => ruleIn(w, name, area, act, rule));
  const openUsage = (goes: Spot) => go({ open: "usage", detail: null, spot: goes });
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
  const recency = useMemo(() => recencyOf(world, usageSnapshot), [world, usageSnapshot]);
  const { stock, byHandCount } = useMemo(() => {
    if (!shop) return { stock: [], byHandCount: 0 };
    const got = new Set(mine.map((r) => r.name));
    const rows = shop.options.filter((o) => !got.has(o.name));
    if (!readOnly) return { stock: rows, byHandCount: 0 };
    /* A service Connect has no address for is added by hand, and its row says
       so before it is pressed. Those rows wait behind one control, so the list
       you look around first is the list Connect can add. */
    const addable = (o: Option) => o.here === true || toolDoorOf(o).protocol !== undefined;
    const byHand = (o: Option): Option => o.act !== undefined || toolDoorOf(o).kind === "Command line" ? o
      : { ...o, act: "Add it manually", said: "No known address" };
    const rest = rows.filter((o) => !addable(o));
    return { stock: [...rows.filter(addable), ...(showByHand ? rest.map(byHand) : [])], byHandCount: rest.length };
  }, [shop, held, readOnly, showByHand]);
  const stockShelves = shop ? shop.shelves
    .map((a) => ({ ...a, held: stock.filter((o) => o.aisle === a.name).length }))
    .filter((a) => a.held) : undefined;
  const deedsOnPlace = (name: string): Deed[] | null => {
    const held = findThing(world, "models", name);
    if (!held) return null;
    if (readOnly && !(held.control && connectionControl)) return [{ name: "Manage", run: () => openSheet(name) }];
    return [
      { name: "Manage", run: () => openSheet(name) },
      {
        name: leaveWord(world, "models", held), danger: true,
        run: () => { if (readOnly) connectionControl?.("disconnect", held); else { setSheet(true); start(leaveFlow(world, "models", held)); } },
      },
    ];
  };
  const { modelIntent, toolIntent, connectionControl, agentControl, accessIntent, openWorkbench, openWorkspace } =
    useProductionIntents({ world, readOnly, desktop, onProductIntent });
  const importSkillFolder = () => onProductIntent?.(desktop ? { kind: "skill_import" } : { kind: "skill_import", unavailableReason: inApp("This page cannot import a Skill folder, because a web page cannot open folders on this Mac.") });
  const packageAction = (thing: Thing, command: "enable" | "disable" | "update" | "recover" | "uninstall") => {
    const control = thing.packageControl;
    if (readOnly && control) onProductIntent?.({ kind: "package_action", command, packageId: control.packageId, revision: control.revision, label: control.label ?? thing.name, license: control.license, source: control.source, desiredState: control.desiredState, harnesses: control.harnesses });
  };
  const addPlace = (o: Option) => {
    if (readOnly) { onProductIntent?.(modelIntent(o)); return; }
    setMenu(false);
   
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
    ? menuActions.map((action) => action.host ? { ...action, off: "These need the Connect app." } : action)
    : limitTo(menuActions, !readOnly && !!stage.limited);
  const onAttend = (item: Attend) => {
    if (readOnly && item.controlApproval) { onProductIntent?.({ kind: "resume_approval", ...item.controlApproval }); return; }
    if (readOnly && item.controlSignIn) { onProductIntent?.({ kind: "finish_sign_in", ...item.controlSignIn }); return; }
    if (readOnly && item.controlAction === "restart_connect") { onProductIntent?.({ kind: "lifecycle", action: "restart", ...(!desktop ? { unavailableReason: inApp("This page cannot restart Connect, because the page itself runs through Connect.") } : {}) }); return; }
    if (readOnly && item.controlAction === "check_keychain") { void onRefresh?.(); return; }
    if (readOnly && item.controlAction === "agent_detach") { const thing = (world.agents.rows ?? world.agents.marks).find((row) => row.agentControl?.agentId === item.controlAgentId); if (thing) agentControl?.(thing, "detach"); return; }
    if (readOnly && item.controlAction === "workbench_update") { onProductIntent?.(desktop ? { kind: "workbench_update", operation: item.controlOperation, targetVersion: item.controlTargetVersion } : { kind: "workbench_update", operation: item.controlOperation, targetVersion: item.controlTargetVersion, unavailableReason: inApp("This page cannot install or update the Harness Orchestration Pane, because that changes programs on this Mac.") }); return; }
    const ask = askById(world, item.id);
    if (ask) { start(approveFlow(world, ask)); return; }
    if (item.to?.open === "update") { start(updateFlow(stage)); return; }
    if (item.to) go({ open: item.to.open, detail: item.to.detail ?? null, spot: null });
  };
  useNotices(wants, readOnly ? trust : undefined, (item) => { if (item) onAttend(item); else openList("attention"); }, projectionWorld);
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
   
    void Promise.resolve(built).then((flow) => setFlow({ step: 0, ...flow, value: { ...flow.seed } }));
  };
  const getAgent = (o: Option) => {
    if (readOnly) {
      onProductIntent?.({ kind: "agent_action", command: "attach", agentId: "", label: o.name, unavailableReason: `Install ${o.name} on this Mac first. Then Connect can attach it.` });
      return;
    }
    setMenu(false);
   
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
  /* A thing removed while its sheet is open leaves the sheet with nothing to show, so it shuts. */
  useEffect(() => { if (sheet && !flow && detail !== null && !thing) shutSheet(); }, [sheet, flow, detail, thing]);
  const hands = { world, openSheet, holdSheet: () => setSheet(true), start };
  const deedsFor = (o: Option) => readOnly
    ? (o.got ? [{ name: "Manage", run: () => openSheet(o.name) }] : null)
    : deedsForOption(hands, o);
  const forGroup = (head: string, rows: Thing[]) => readOnly ? [] : deedsForGroup(hands, head, rows);
  const runAction = (action: Action) => {
    if (action.off && !readOnly) return;
    if (action.go) { openList(action.go); return; }
    if (action.update) {
      setMenu(false);
      if (readOnly) onProductIntent?.({ kind: "product_update", ...(!desktop ? { unavailableReason: inApp("This page cannot update Connect, because an update replaces the Connect app on this Mac.") } : {}) });
      else start(updateFlow(stage));
      return;
    }
    if (readOnly && (action.start || action.run === "Stop Connect" || action.run === "Restart Connect")) {
      const lifecycle = action.start ? "start" : action.run === "Stop Connect" ? "stop" : "restart";
      setMenu(false);
      onProductIntent?.({ kind: "lifecycle", action: lifecycle, ...(!desktop ? { unavailableReason: inApp(`This page cannot ${lifecycle} Connect, because the page itself runs through Connect.`) } : {}) });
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
  const sectionTop = useRef<HTMLHeadingElement>(null);
  // The home button that opened a list is hidden or gone once it opens, so the list heading takes the focus.
  useEffect(() => {
    const at = document.activeElement;
    if (at === null || at === document.body || at.closest("[inert]")) sectionTop.current?.focus();
  }, [open, detail]);
  useEffect(() => {
    if (open !== null) return;
    const at = document.activeElement;
    if (at === null || at === document.body || at.closest("[inert]")) homeOpener.current?.focus();
    homeOpener.current = null;
  }, [open]);
  const stepBack = () => { if (flow) outFlow(); else back(); };
  const stepOn = () => { if (!flow) ahead(); };
  const canBack = !!flow || past.length > 0;
  const canOn = !flow && future.length > 0;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      /* Escape goes up, never back through history: from a thing to its list,
         from a list to Home. History could hold the thing a list was reached
         from, so Escape on a list opened the thing again. An open dialog or
         menu takes the key for itself. */
      if (event.key === "Escape") {
        if (document.querySelector("[aria-modal=true], [role=menu], [role=listbox]")) return;
        setMenu(false);
        if (flow) { outFlow(); return; }
        if (spot) { setSpot(null); return; }
        if (open !== null) go({ open: detail ? open : null, detail: null, spot: null });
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
        world={world} recency={recency} shadow={shadow} ready={ready} spine={spine}
        layout={layout} box={box} still={still} stale={!!stage.stale}
        open={open} detail={detail} flow={!!flow} usage={usage} index={index}
        menu={menu} actions={actions} setHover={setHover}
        onCore={() => { setMenu(false); setFlow(null); setDetail(null); setOpen(null); }}
        onList={openList}
        onFold={() => { setMenu(false); setOpen(null); }}
        onUsage={() => openList("usage")}
        onMenu={setMenu}
        onAction={runAction}
        onFind={() => setFinding(true)}
      />
      <Search open={finding} onOpenChange={setFinding} world={world} packages={readOnly ? packageSources : undefined} onThing={openThing} onProvider={addPlace} onService={addService}
        onPackage={(item) => item.install && onProductIntent?.({ kind: "package_install", label: item.install.label, license: item.install.license, source: item.install.source, desiredState: "enabled" })} />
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
        shown={ready && !spine && !menu} still={still}
        hover={hover} setHover={setHover} onList={openList}
        /* Live, every Add opens its own list, where you pick what to add and
           the way to add it by hand waits at the foot. Connect apps & data
           lands on apps and data, whichever tab was open last. */
        onAct={(key) => {
          if (!readOnly) { start(addFlow(key)); return; }
          if (key === "connections") setTab("connections");
          openList(key);
        }}
        onAttend={onAttend}
        onStart={onStart}
        onUpdate={() => start(updateFlow(stage))}
        onBench={() => { setMenu(false); if (readOnly) openWorkspace("new"); else start(pickBenchFlow(world, stage.agent, !!stage.limited)); }}
        onWorkspace={readOnly && desktop && onProductIntent ? openWorkspace : undefined}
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
            who={accountWho} account={accountSnapshot} note={accountNote} linkedRun={linkedRun}
            onSignInAction={onSignInAction}
            onCancelAction={onCancelAction}
            onSignOutAction={onSignOutAction}
            onRoomWakeAction={onRoomWakeAction}
            onRefresh={onRefresh}
            onThing={(key, name) => go({ open: key, detail: name, spot: null })}
          />
        ) : worries ? (
          <div className="panel" key="attention">
            <div className="body-top"><h3>Needs attention<span className="count num">{wants.length}</span></h3></div>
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
        ) : activity ? (
          <Activity read={onToolCalls} events={builtTools} onStop={builtTools ? async (invocationId) => { await builtTools.schedule({ op: "stop", invocationId }); } : undefined} />
        ) : built ? (
          <BuiltTools control={builtTools} opens={detail ?? undefined} />
        ) : trusting ? (
          <Trust control={trust} opens={detail ?? undefined} />
        ) : usage ? (
          usageSnapshot ? <ProductionUsage usage={usageSnapshot} faces={usageFacesOf(world)} has={{ models: countOf(world, "models") > 0, agents: listOf(world, "agents").some((agent) => !agent.idle) }} stopped={stage.health === "Stopped"} offline={!!stage.offline} onQuery={onUsageQuery} onExport={onUsageExport} /> : <Usage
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
            onPackageIntent={readOnly ? onProductIntent : undefined}
            onSwitch={onModelSwitch}
            usageSnapshot={usageSnapshot} onUsageQuery={onUsageQuery}
            onWorkbench={readOnly ? openWorkbench : undefined}
          />
        ) : (
          <div className="panel" key={`l:${section.key}`}>
            <div className="body-top">
              <h3 ref={sectionTop} tabIndex={-1}>{section.key === "connections" || section.key === "models" || section.key === "agents"
                ? section.label
                : <>{section.label}<span className="count num">{countOf(world, section.key)}</span></>}</h3>
              {section.key === "connections" || section.key === "models"
                || section.key === "agents" ? null : (
                <button
                  className={`add${readOnly && section.key === "skills" && skillsLead === "folder" ? " lead" : ""}`}
                  onClick={() => readOnly && section.key === "skills" ? importSkillFolder() : start(addFlow(section.key))}
                >{readOnly && section.key === "skills" ? "Add a skill folder" : body.add}</button>
              )}
            </div>
            {section.key === "models" ? (
              <ModelsBody
                world={world} tab={mTab} setTab={setMTab} deedsOnPlace={deedsOnPlace} onOpen={openSheet} onAdd={addPlace}
                onModel={(name) => openThing("models", name)} onOffer={offerModel} onSwitch={onModelSwitch}
              />
            ) : section.key === "connections" ? (<>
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
              {tab === "connections" ? (
                <Browse
                  key="shop"
                  options={[...mine, ...stock]}
                  shelves={stockShelves}
                  seat={shop ? `Search ${commas(mine.length + stock.length)} services`
                    : noShop ? "Search your own. Reload for the catalogue"
                      : "Reading the catalogue"}
                  tail={shop ? shop.tail : undefined}
                  page={100} wide={true}
                  act="Add"
                  menuFor={deedsFor}
                  onPick={(o) => (o.got ? openSheet(o.name) : addService(o))}
                  head={<>{readOnly ? <BrowserSetup onIntent={onProductIntent} /> : null}{mine.length ? <ConnectedShelf list={listOf(world, "connections")} onOpen={openSheet} forGroup={forGroup} /> : null}</>}
                  foot={byHandCount ? (
                    <button type="button" className="see-all by-hand" aria-pressed={showByHand} onClick={() => setShowByHand(!showByHand)}>
                      {showByHand ? "Hide" : "Show"} services without a known address ({commas(byHandCount)})
                    </button>
                  ) : null}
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
                      const command = row.state === "Update available" ? "update" : packageMend(row.packageControl.lifecycleState, row.packageControl.trouble);
                      if (command) packageAction(row, command); else openThing("packages", row.name);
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
              )}
            </>) : section.key === "skills" ? (
              <SkillList
                world={world}
                available={readOnly ? [] : undefined}
                onImport={readOnly ? () => onProductIntent?.({ kind: "agent_import" }) : undefined}
                importLead={readOnly && skillsLead === "import"}
                onSkill={(name) => openThing("skills", name)}
                onHarness={readOnly ? onProductIntent : undefined}
                onSwitch={(row, on) => {
                  /* The switch asks for what the daemon accepts from where the package settled. A change still running, or a copy left behind, opens the page that says why. */
                  if (readOnly) { const command = row.packageControl ? packageCommand(row.packageControl.lifecycleState, on) : undefined; if (command) packageAction(row, command); else openThing("skills", row.name); return; }
                  start(on ? enableNamedFlow(world, row.name, stage.skill) : disableSkillFlow(row));
                }}
                onDeed={(row) => {
                  if (readOnly) {
                    const command = row.state === "Update available" ? "update" : row.packageControl ? packageMend(row.packageControl.lifecycleState, row.packageControl.trouble) : undefined;
                    if (command) packageAction(row, command); else openThing("skills", row.name);
                    return;
                  }
                  const deed = skillDeed(world, row, stage.skill, (t) => enableNamedFlow(world, t.name, stage.skill));
                  if (deed) start(deed.flow());
                }}
                onAdd={(name) => start(enableNamedFlow(world, name, stage.skill))}
              />
            ) : section.key === "agents" ? (
              <AgentList
                world={world}
                onAgent={(name) => openThing("agents", name)}
                onGet={getAgent}
                onImport={readOnly ? () => onProductIntent?.({ kind: "agent_import" }) : undefined}
                onDeed={(row) => {
                  if (readOnly) { if (agentWord(row.state) === "Open") openWorkbench(row); else agentControl?.(row); return; }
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
              onPackageIntent={readOnly ? onProductIntent : undefined}
              onSwitch={onModelSwitch}
              usageSnapshot={usageSnapshot} onUsageQuery={onUsageQuery}
              onWorkbench={readOnly ? openWorkbench : undefined}
            />
          ) : null}
        </Sheet>
      ) : null}
      <p
        className={`hint${toasting || spine || menu || !ready || wants.length || stage.update || stage.progress !== undefined || stage.health === "Stopped" ? " fade-out" : ""}`}
        /* On the line of the menu button in the corner, whose centre is
           48 from the floor, so the words keep clear of the window edge. */
        style={{ top: box.h - 48, translate: "0 -50%" }}
      >
        Click a circle to open it. Press Escape to come back.
      </p>
    </div>
  );
}
