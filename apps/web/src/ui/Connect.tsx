import { useEffect, useMemo, useRef, useState } from "react";
import { countOf, dropKeyIn, findThing, homeKeyIn, leaveWord, listOf, offerIn, rotateIn, ruleIn, turnIn } from "../data/world";
import { titleOf, underOf } from "../data/links";
import { ConnectedShelf, ThingRow } from "./LinkList";
import { BrowserSetup } from "./BrowserSetup";
import { ModelsBody } from "./ModelsBody";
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
import { selfOf, troubleOf } from "../data/connect";
import { leaveFlow } from "../flows/field";
import type { Flow, Option, PickStep, Running, Values } from "../flows/types";
import { SECTION_KEYS } from "../data/types";
import type { Attend, Rule, SectionKey, Spot, Thing, Turn, World } from "../data/types";
import { AccountDoor } from "./AccountDoor";
import { usePhoneCodeAsk } from "./Phone";
import { useDesktopLink } from "./account-live";
import { accountWorry, moodOf, signedOf, type AccountMood } from "../data/enclavis";
import { AgentList } from "./AgentList";
import { SkillList } from "./SkillList";
import { PackageList } from "./PackageList";
import { Attention } from "./Attention";
import { Bell } from "./Bell";
import { Browse } from "./Browse";
import type { Deed } from "./Deeds";
import { Diagnostics } from "./Diagnostics";
import { FlowPanel } from "./FlowPanel";
import { sectionOf } from "./geometry";
import { Home } from "./Home";
import { ICONS } from "./icons";
import { HITS, type Place } from "./nav";
import { Sheet } from "./Sheet";
import { Sidebar } from "./Sidebar";
import { Settings, Updates } from "./Settings";
import { Search, type SearchLands } from "./Search";
import { commandsFor } from "./connect-commands";
import { seek as seekRow } from "./seek";
import { ThingPanel } from "./ThingPanel";
import { Usage } from "./Usage";
import { ProductionUsage } from "./ProductionUsage";
import { usageFacesOf } from "./usage-faces";
import { Activity } from "./Activity";
import { BuiltTools } from "./BuiltTools";
import { Trust } from "./Trust";
import { Brain } from "./Brain";
import { Logins } from "./Logins";
import { useNotices } from "./notices";
import { toolDoorOf, useProductionIntents } from "./useProductionIntents";
import { inApp } from "../product-control/plain";
import { onLan } from "../product-control/transport";
import { packageCommand, packageMend } from "../product-control/package-truth";
import { attachAll, installHarness, rememberAccess } from "../product-control/setup-run";
import { useHolds } from "../product-control/Holds";
import type { ConnectProps } from "./connect-props";
import { MAC, THIS_MAC } from "../data/platform";
/** The page header names fixed pages; section pages take their section label. */
const TITLES: Record<string, string> = {
  settings: "Settings", account: "Account", diagnostics: "Diagnostics", attention: "Needs attention",
  activity: "Activity", built: "Built tools", trust: "Permissions", usage: "Usage", brain: "Brain", logins: "Logins",
  "add-connection": "Add connection", "add-provider": "Add provider",
};
/** The one main button in a list page header, by the page. Models and Connections open their catalogue page. */
const HEAD_ADD: Partial<Record<string, readonly [SectionKey, string]>> = {
  models: ["models", "Add provider"], connections: ["connections", "Add connection"], skills: ["skills", "Add skill"], packages: ["packages", "Add package"],
};
export function Connect({ shadow, stage, still, onHealth, onStart, projectionWorld, readOnly = false, accountWho, accountSnapshot, accountNote, usageSnapshot, onUsageQuery, onPlanLimits, onUsageExport, onUsageShare, onToolCalls, builtTools, trust, memory, logins, packageSources, packageSourceFailure, onSignInAction, onCancelAction, onSignOutAction, onRoomWakeAction, onModelSwitch, onRefresh, onProductIntent, desktop = false, productionSelf, onDiagnosticsExport, onWatch }: ConnectProps) {
  const [open, setOpen] = useState<string | null>(null);
  const codeAsk = usePhoneCodeAsk();
  const [finding, setFinding] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [shop, setShop] = useState<Shop | null>(null);
  const [noShop, setNoShop] = useState(false);
  const [showByHand, setShowByHand] = useState(false);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [range, setRange] = useState<Range>(RANGES[2]!);
  const [localWorld, setWorld] = useState<World>(() => projectionWorld ?? worldFor(stage));
  // Keep Account, Home, detail actions and the sidebar on the same status read.
  const world = projectionWorld ?? localWorld;
  const paused = useHolds()?.paused === true;
  const [localMood, setMood] = useState<AccountMood>(() => moodOf(stage.signed, stage.account));
  const mood = projectionWorld ? moodOf(stage.signed, stage.account) : localMood;
  const signed = signedOf(mood);
  const [flow, setFlow] = useState<Running | null>(null);
  const [deep, setDeep] = useState<string | null>(null);
  const isOpen = open !== null;
  const usage = open === "usage";
  const account = open === "account";
  const doctor = open === "diagnostics";
  const activity = open === "activity";
  const built = open === "built";
  const trusting = open === "trust";
  const brain = open === "brain";
  const keys = open === "logins";
  const worries = open === "attention";
  /* With no skills yet, one way in leads: bring them from the harnesses on this Mac, or else add a folder. */
  const skillsLead = listOf(world, "skills").length ? undefined : (world.agents.rows ?? world.agents.marks).some((thing) => thing.agentControl?.installed) ? "import" : "folder";
  const wants = orderWants([...askAttends(world), ...worriesOf(stage), ...accountWorry(mood, world)]);
  const settings = open === "settings";
  const loose = usage || account || doctor || worries || activity || built || trusting || brain || keys || settings;
  /* The catalogue of what you can add is its own page under Models or Connections. */
  const adding = open === "add-connection" ? "connections" : open === "add-provider" ? "models" : null;
  const section = sectionOf(adding ?? open);
  const thing = detail && !loose ? findThing(world, section.key, detail) : null;
  const watched = !isOpen || loose ? null : section.key === "skills" ? "skills" : section.key === "packages" ? "packages" : null;
  useEffect(() => { onWatch?.(watched); }, [watched, onWatch]);
  const trail = thing && !readOnly ? trailOf(section.key, thing, stage.usage) : undefined;
  useEffect(() => {
    if (readOnly && projectionWorld && !paused && !stage.stale && stage.health === "Ready") rememberAccess(projectionWorld.agents.rows ?? projectionWorld.agents.marks, accountSnapshot);
    if (!projectionWorld) { setWorld(worldFor(stage)); setMood(moodOf(stage.signed, stage.account)); }
  }, [stage, projectionWorld, readOnly, accountSnapshot, paused]);
  useEffect(() => {
    setOpen(stage.shows?.key ?? stage.opens ?? null);
    setDetail(stage.shows?.name ?? null); setSpot(null); returnFocus.current = null; setFlow(null);
    setPast([]); setFuture([]);
    if (stage.removing) {
      const built = lifecycleFlow("Remove Connect", { as: stage.removing });
      setFlow({ step: 0, ...built, value: {} });
    }
  }, [stage.key]);
  const [past, setPast] = useState<Place[]>([]);
  const [future, setFuture] = useState<Place[]>([]);
  const land = (p: Place) => { setOpen(p.open); setDetail(p.detail); setSpot(p.spot); };
  const here = (): Place => ({ open, detail, spot });
  const shut = () => { setFlow(null); };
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
  useEffect(() => { const to = () => openList("account"); window.addEventListener("connect-account", to); return () => window.removeEventListener("connect-account", to); });
  /* A service a harness asked the owner to connect: one Connect has opens, any other is searched in the shop, and only the owner's own Add starts it. */
  const [asked, setAsked] = useState<string | null>(null);
  const linkedRun = useDesktopLink(accountSnapshot, open, (to) => go({ open: to, detail: null, spot: null }), (service) => { setAsked(service); openList("add-connection"); });
  const [sheet, setSheet] = useState(false);
  const offerModel = (name: string, offer: string[] | "all" | null) => setWorld((w) => offerIn(w, name, offer));
  const homeKey = (name: string, tail: string) => setWorld((w) => homeKeyIn(w, name, tail));
  const setTurn = (name: string, turn: Turn) => setWorld((w) => turnIn(w, name, turn));
  const rotateKey = (name: string) => setWorld((w) => rotateIn(w, name));
  const dropKey = (name: string, tail: string) => setWorld((w) => dropKeyIn(w, name, tail));
  const setRule = (name: string, area: string, act: string | null, rule: Rule) =>
    setWorld((w) => ruleIn(w, name, area, act, rule));
  const openUsage = (goes: Spot) => go({ open: "usage", detail: null, spot: goes });
  const wantsShop = open === "add-connection" && (!detail || sheet);
  const wantsPlaces = open === "add-provider" && (!detail || sheet);
  const held = listOf(world, "connections").map((r) => `${r.name}${r.idle ? "?" : ""}${r.listed ? `@${r.listed}` : ""}`).join("|");
  const stocked = useRef<string | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!wantsShop || stocked.current === held) return;
    let live = true;
    setNoShop(false);
    /* Each read gives a new world, so the list counts as stocked only once an answer lands. */
    void shopFor(world).then(
      (got) => { if (live) { stocked.current = held; setShop(got); } },
      () => { if (live) { stocked.current = held; setNoShop(true); } },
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
  const { stock, byHandCount } = useMemo(() => {
    if (!shop) return { stock: [], byHandCount: 0 };
    const got = new Set(mine.map((r) => r.name));
    const listedAs = new Map(mine.flatMap((r) => (r.listed ? [[r.listed, r.name] as const] : [])));
    const rows = shop.options.filter((o) => !got.has(o.name)).map((o) => (listedAs.has(o.name) ? { ...o, connected: listedAs.get(o.name) } : o));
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
    if (readOnly && !(held.control && connectionControl)) return [{ name: "Manage", run: () => openThing("models", name) }];
    return [
      { name: "Manage", run: () => openThing("models", name) },
      {
        name: leaveWord("models"), danger: true,
        run: () => { if (readOnly) connectionControl?.("disconnect", held); else { setSheet(true); start(leaveFlow("models", held)); } },
      },
    ];
  };
  const { modelIntent, toolIntent, connectionControl, agentControl, accessIntent, openWorkbench, openWorkspace } =
    useProductionIntents({ world, readOnly, desktop, onProductIntent });
  const importSkillFolder = () => onProductIntent?.(desktop ? { kind: "skill_import" } : { kind: "skill_import", unavailableReason: inApp(`This page cannot import a Skill folder, because a web page cannot open folders on ${THIS_MAC}.`) });
  const packageAction = (thing: Thing, command: "enable" | "disable" | "update" | "recover" | "uninstall") => {
    const control = thing.packageControl;
    if (readOnly && control) onProductIntent?.({ kind: "package_action", command, packageId: control.packageId, revision: control.revision, label: control.label ?? thing.name, license: control.license, source: control.source, desiredState: control.desiredState, harnesses: control.harnesses });
  };
  const addPlace = (o: Option) => {
    if (readOnly) { onProductIntent?.(modelIntent(o)); return; }
   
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
    ? menuActions.map((action) => action.host ? { ...action, off: "Open the Connect app to use this." } : action)
    : limitTo(menuActions, !readOnly && !!stage.limited);
  const onAttend = (item: Attend) => {
    if (item.signInRequestId) { window.dispatchEvent(new CustomEvent("connect-sign-in", { detail: item.signInRequestId })); return; }
    if (readOnly && item.controlApproval) { onProductIntent?.({ kind: "resume_approval", ...item.controlApproval }); return; }
    if (readOnly && item.controlQuestion) { onProductIntent?.({ kind: "answer_question", question: item.controlQuestion }); return; }
    if (readOnly && item.controlSignIn) { onProductIntent?.({ kind: "finish_sign_in", ...item.controlSignIn }); return; }
    if (readOnly && item.controlAction === "restart_connect") { onProductIntent?.({ kind: "lifecycle", action: "restart", ...(!desktop ? { unavailableReason: inApp("This page cannot restart Connect, because the page itself runs through Connect.") } : {}) }); return; }
    if (readOnly && item.controlAction === "check_keychain") { void onRefresh?.(); return; }
    if (readOnly && (item.controlAction === "agent_detach" || item.controlAction === "agent_repair")) { const thing = (world.agents.rows ?? world.agents.marks).find((row) => row.agentControl?.agentId === item.controlAgentId); if (thing) agentControl?.(thing, item.controlAction === "agent_detach" ? "detach" : undefined); return; }
    if (readOnly && item.controlAction === "workbench_update") { onProductIntent?.(desktop ? { kind: "workbench_update", operation: item.controlOperation, targetVersion: item.controlTargetVersion } : { kind: "workbench_update", operation: item.controlOperation, targetVersion: item.controlTargetVersion, unavailableReason: inApp(`This page cannot install or update the Harness Orchestration Pane, because that changes programs on ${THIS_MAC}.`) }); return; }
    const ask = askById(world, item.id);
    if (ask) { start(approveFlow(world, ask)); return; }
    if (item.to?.open === "update") { start(updateFlow(stage)); return; }
    if (item.id.startsWith("setup:") && item.to?.open === "models") { openList("models"); return; }
    if (item.to?.open === "models") { openList("add-provider"); return; }
    if (item.to) go({ open: item.to.open, detail: item.to.detail ?? null, spot: null });
  };
  useNotices(wants, (item) => { if (item) onAttend(item); else openList("attention"); });
  /* The sidebar's Needs attention word goes to the one thing that wants you, or to the list. */
  const seek = () => {
    const item = wants.find((want) => want.id === "daemon") ?? (wants.length === 1 ? wants[0] : undefined);
    if (item) onAttend(item); else openList("attention");
  };
  const recover = (run: string | undefined) => {
    if (!run) return;
    if (run === "start") { onStart(); return; }
    const built = recoverFlow(run);
    if (built) start(built);
  };
  const start = (built: Flow | Promise<Flow>) => {
    if (readOnly) return;
    returnFocus.current = document.activeElement as HTMLElement | null;
   
    void Promise.resolve(built).then((flow) => setFlow({ step: 0, ...flow, value: { ...flow.seed } }));
  };
  const getAgent = (o: Option) => {
    if (readOnly) { void installHarness(o.name, findThing(world, "agents", o.name), onRefresh); return; }
   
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
   
    setSheet(true);
    void Promise.resolve(addConnectionFlow(world)).then((built) => setFlow({
      ...built,
      steps: [...built.steps.slice(0, 1), ...askedOf(o, undefined, world), ...built.steps.slice(1)],
      step: 1,
      value: { what: o },
    }));
  };
  const pick = (o: Option) => (o.got ? openSheet(o.name) : o.connected ? openSheet(o.connected) : addService(o));
  useEffect(() => {
    if (asked === null) return;
    if (open !== "add-connection") { setAsked(null); return; }
    const named = [...mine, ...stock.filter((o) => o.connected)].find((o) => o.name.toLowerCase() === asked.toLowerCase());
    if (named) { setAsked(null); pick(named); }
  }, [asked, open, shop]);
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
      if (readOnly) onProductIntent?.({ kind: "product_update", ...(!desktop ? { unavailableReason: inApp(`This page cannot update Connect, because an update replaces the Connect app on ${THIS_MAC}.`) } : {}) });
      else start(updateFlow(stage));
      return;
    }
    if (readOnly && (action.start || action.run === "Stop Connect" || action.run === "Restart Connect")) {
      const lifecycle = action.start ? "start" : action.run === "Stop Connect" ? "stop" : "restart";
      onProductIntent?.({ kind: "lifecycle", action: lifecycle, ...(!desktop ? { unavailableReason: inApp(`This page cannot ${lifecycle} Connect, because the page itself runs through Connect.`) } : {}) });
      return;
    }
    if (action.start) { onStart(); return; }
    if (action.run) start(lifecycleFlow(action.run, { fails: stage.restartFails }));
  };
  /* The search runs the window's own buttons: Home's Add, a harness row's Attach and Detach, the Settings rows. */
  const actOn = (key: SectionKey) => {
    if (key === "models" || key === "connections") { openList(key === "models" ? "add-provider" : "add-connection"); return; }
    if (readOnly && key === "skills") { importSkillFolder(); return; }
    if (!readOnly) start(addFlow(key)); else openList(key);
  };
  const headAdd = (flow && !sheet) || (detail !== null && !sheet) || open === null ? undefined : HEAD_ADD[open];
  const harnessDeed = (thing: Thing, command: "attach" | "detach") => {
    if (readOnly) { agentControl?.(thing, command); return; }
    if (command === "detach") { start(leaveFlow("agents", thing)); return; }
    const deed = agentDeed(thing, stage.agent, (t) => installAgentFlow(world, t, stage.agent), (t) => attachHeldFlow(world, t, stage.agent), !!stage.limited);
    if (deed) start(deed.flow);
  };
  /* An installed package's program connects as a tool source in place; its sheet opens only if Connect then asks something. */
  const useAsTool = (thing: Thing) => { const tool = thing.packageControl?.toolSource; if (tool) onProductIntent?.({ kind: "add_tool_source", protocol: tool.protocol, source: tool.source, label: thing.name, inPlace: true }); };
  const commands = commandsFor({
    world, wants, actions, tokens: readOnly, onAttend, runAction, onAct: actOn, onHarness: harnessDeed, openThing,
    ...(readOnly ? { useAsTool } : {}),
    openList: (key) => key === null ? go({ open: null, detail: null, spot: null }) : openList(key),
    makeToken: (thing) => { openThing("agents", thing.name); seekRow("token-make"); },
    ...(builtTools ? { sendEvents: () => { openList("activity"); seekRow("send-events", true); } } : {}),
  });
  const lands: SearchLands = {
    trust: (agentId, key) => { go({ open: "trust", detail: agentId, spot: null }); if (key) seekRow(`trust:${key}`); },
    built: (tool) => go({ open: "built", detail: tool, spot: null }),
    token: (agentId, tokenId) => { const owner = (world.agents.rows ?? world.agents.marks).find((row) => row.agentControl?.agentId === agentId); if (owner) { openThing("agents", owner.name); seekRow(`token:${tokenId}`); } },
    call: (invocationId) => { openList("activity"); seekRow(`call:${invocationId}`); },
    settings: (find) => { openList("settings"); seekRow(find); },
  };
  useEffect(() => {
    const to = (event: Event) => {
      const { agentId, connection, caller } = (event as CustomEvent<{ agentId: string; connection: string; caller?: string }>).detail;
      const owner = (world.agents.rows ?? world.agents.marks).find((row) => row.agentControl?.agentId === agentId);
      if (owner) { openThing("agents", owner.name); seekRow(`scope:${connection}`); } else if (caller) { openThing("connections", connection); seekRow(`scope:${caller}`); }
    };
    window.addEventListener("connect-scope", to); return () => window.removeEventListener("connect-scope", to);
  });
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
  /* Only a page under a list has a way back: a thing, a catalogue, a flow, or a page reached from Settings or Skills. */
  const upTo = thing && !sheet ? section.key : adding ?? (account || doctor ? "settings" : open === "packages" ? "skills" : null);
  const inner = (!!flow && !sheet) || upTo !== null;
  const stepBack = () => { if (flow) outFlow(); else if (past.length) back(); else if (upTo) openList(upTo); };
  const stepOn = () => { if (!flow) ahead(); };
  const canBack = inner;
  const canOn = inner && !flow && future.length > 0;
  const [headSlot, setHeadSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      /* Escape goes up, never back through history: from a thing to its list,
         from a list to Home. History could hold the thing a list was reached
         from, so Escape on a list opened the thing again. An open dialog or
         menu takes the key for itself, and a Radix one that closed on it has
         already marked it handled. */
      if (event.key === "Escape") {
        if (event.defaultPrevented || document.querySelector("[aria-modal=true], [role=menu], [role=listbox]")) return;
        if (flow) { outFlow(); return; }
        if (spot) { setSpot(null); return; }
        if (open !== null) go({ open: detail ? open : open === "account" || open === "diagnostics" ? "settings" : open === "packages" ? "skills" : adding, detail: null, spot: null });
        return;
      }
      if (event.key === "," && (MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) && !event.altKey) { event.preventDefault(); openList("settings"); return; }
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
  const headTitle = flow && !sheet ? flow.title
    : open === null ? "Home"
      : TITLES[open] ?? section.label;
  return (
    <div className="app-shell">
      <Sidebar
        world={world} open={flow && !sheet ? null : open} health={stage.health} offline={!!stage.offline} still={still}
        onGo={(key) => { if (key === null) { setFlow(null); go({ open: null, detail: null, spot: null }); } else openList(key); }}
        onFind={() => setFinding(true)} onSeek={seek}
      />
      <Search open={finding} onOpenChange={setFinding} world={world} health={stage.health} packages={readOnly ? packageSources : undefined} commands={commands} trust={trust} builtTools={builtTools} calls={onToolCalls} lands={lands} onThing={openThing} onProvider={addPlace} onService={addService}
        onPackage={(item) => item.install && onProductIntent?.({ kind: "package_install", label: item.install.label, license: item.install.license, source: item.install.source, desiredState: "enabled" })} />
      <main className="page">
        <header className="page-head">
          {canBack ? <button type="button" className="btn round" aria-label="Back" title="Back" onClick={stepBack}>{ICONS.back}</button> : null}
          {canOn ? <button type="button" className="btn round" aria-label="Forward" title="Forward" onClick={stepOn}>{ICONS.twist}</button> : null}
          {thing && !sheet && !flow ? <div className="head-slot" ref={setHeadSlot} /> : <>
            <h1>{headTitle}</h1>
            <span className="grow" />
            {headAdd && !(readOnly && headAdd[0] === "packages") ? <button type="button" className="btn main" onClick={() => actOn(headAdd[0])}>{ICONS.plus}{headAdd[1]}</button> : null}
          </>}
          <Bell list={wants} open={worries} onOpen={() => openList("attention")} />
        </header>
      <div className={`page-body${wantsShop || wantsPlaces || brain ? " wide" : ""}`}>
        {flow && !sheet ? (
          <FlowPanel flow={flow} onSet={setFlow} onOut={outFlow} onShut={() => setFlow(null)} onQuit={quitFlow} onEnd={endFlow}
            onGo={(key) => start(addFlow(key as SectionKey))} shadow={shadow} />
        ) : open === null ? codeAsk.asked ? null : (
          <Home
            world={world} stage={stage} wants={wants} still={still} onList={openList}
            account={accountSnapshot}
            onAct={actOn}
            onAttend={onAttend}
            onStart={onStart}
            onUpdate={() => start(updateFlow(stage))}
            updates={<Updates actions={actions} onAction={runAction} />}
            onBench={() => { if (readOnly) openWorkspace("new"); else start(pickBenchFlow(world, stage.agent, !!stage.limited)); }}
            onSession={readOnly && desktop && onProductIntent ? openWorkbench : undefined}
            onWorkspace={readOnly && desktop && onProductIntent ? openWorkspace : undefined}
            recent={onToolCalls}
            unused={usageSnapshot?.status === "empty"}
            onPlace={readOnly ? addPlace : undefined}
            onRefresh={onRefresh}
            onHarness={(name) => openThing("agents", name)}
          />
        ) : settings ? (
          <Settings actions={actions} health={stage.health} onAction={runAction} />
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
          <Activity read={onToolCalls} events={onLan() ? undefined : builtTools} onGo={(key, name) => key === "built" ? go({ open: "built", detail: name, spot: null }) : key === "trust" ? openList("trust") : openThing(key, name)} onStop={builtTools ? async (invocationId) => { await builtTools.schedule({ op: "stop", invocationId }); } : undefined} />
        ) : built ? (
          <BuiltTools control={builtTools} calls={onToolCalls} opens={detail ?? undefined} />
        ) : trusting ? (
          <Trust control={trust} opens={detail ?? undefined} />
        ) : keys ? (
          <Logins control={logins} pulse={world} />
        ) : brain ? (
          <Brain control={memory} modelName={(modelId) => listOf(world, "models").find((model) => model.modelControl?.operationKey === modelId)?.name} />
        ) : usage ? (
          usageSnapshot ? <ProductionUsage usage={usageSnapshot} faces={usageFacesOf(world)} has={{ models: countOf(world, "models") > 0, agents: listOf(world, "agents").some((agent) => !agent.idle) }} stopped={stage.health === "Stopped"} offline={!!stage.offline} onQuery={onUsageQuery} onPlanLimits={onPlanLimits} onExport={onUsageExport} onShare={onUsageShare} shadow={shadow} /> : <Usage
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
            key={`${section.key}:${thing.name}`} head={headSlot} onAddTools={() => openList("add-connection")}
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
            <div className="body-top"><h3 ref={sectionTop} tabIndex={-1}>{adding ? TITLES[open!] : section.label}</h3></div>
            {section.key === "models" ? (
              <ModelsBody
                world={world} adding={adding === "models"} deedsOnPlace={deedsOnPlace} onOpen={(name) => openThing("models", name)} onAdd={addPlace}
                onModel={(name) => openThing("models", name)} onOffer={offerModel} onSwitch={onModelSwitch}
              />
            ) : section.key === "connections" && adding ? (
              <Browse
                key={`shop:${asked ?? ""}`}
                options={[...mine, ...stock]}
                shelves={stockShelves}
                seat={shop ? `Search ${commas(mine.length + stock.length)} services`
                  : noShop ? "Search your own. Reload for the catalogue"
                    : "Reading the catalogue"}
                tail={shop ? shop.tail : undefined}
                page={100} wide={true}
                act="Add"
                menuFor={deedsFor}
                start={asked ?? undefined}
                onPick={pick}
                foot={byHandCount ? (
                  <button type="button" className="see-all by-hand" aria-pressed={showByHand} onClick={() => setShowByHand(!showByHand)}>
                    {showByHand ? "Hide" : "Show"} {commas(byHandCount)} without address
                  </button>
                ) : null}
              />
            ) : section.key === "connections" ? (<>
              {listOf(world, "connections").length ? <ConnectedShelf title="Attached" list={listOf(world, "connections")} onOpen={(name) => openThing("connections", name)} forGroup={forGroup} />
                : <p className="group-none">{world.connections.none}</p>}
              {readOnly ? <BrowserSetup attached={listOf(world, "connections").some((row) => row.browser)} onIntent={onProductIntent} /> : null}
            </>) : section.key === "packages" ? (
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
                {...(readOnly ? { onTool: useAsTool } : {})}
                onAdd={(name) => start(installPackageFlow(world, name))}
                onCatalogue={(item) => {
                  if (!readOnly || item.install === undefined) return;
                  onProductIntent?.({ kind: "package_install", label: item.install.label, license: item.install.license, source: item.install.source, desiredState: "enabled" });
                }}
                onLink={() => start(packLinkFlow(world))}
                onFile={() => start(packFileFlow(world))}
              />
            ) : section.key === "skills" ? (<>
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
              <section className="shelf" aria-label="Packages">
                <div className="shelf-top"><h4>Packages</h4></div>
                <div className="list">
                  <div className="set" data-find="packages">{ICONS.packages}<span>Packages<small>{countOf(world, "packages")} installed, each a source of skills and tools</small></span>
                    <button type="button" className="btn sm" onClick={() => openList("packages")}>Open</button>
                  </div>
                </div>
              </section>
            </>) : section.key === "agents" ? (
              <AgentList
                world={world}
                onAgent={(name) => openThing("agents", name)}
                onGet={getAgent}
                onImport={readOnly ? () => onProductIntent?.({ kind: "agent_import" }) : undefined}
                onAttachAll={readOnly ? (things) => void attachAll(things, onRefresh) : undefined}
                onDeed={(row) => {
                  if (readOnly && row.agentControl && !row.agentControl.installed) { void installHarness(row.name, row, onRefresh); return; }
                  if (readOnly) { if (agentWord(row.state) === "Open") openWorkbench(row); else agentControl?.(row, undefined, true); return; }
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
      </main>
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
      {codeAsk.sheet}
    </div>
  );
}
