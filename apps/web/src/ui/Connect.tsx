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
import { selfOf, troubleOf } from "../data/connect";
import { leaveFlow } from "../flows/field";
import type { Flow, Option, PickStep, Running, Values } from "../flows/types";
import { SECTION_KEYS } from "../data/types";
import type { Attend, Health, Rule, SectionKey, Spot, Stage, Thing, Turn, World } from "../data/types";
import { AccountDoor } from "./AccountDoor";
import { accountWorry, moodOf, signedOf, type AccountMood, type Who } from "../data/enclavis";
import { AgentList } from "./AgentList";
import { SkillList } from "./SkillList";
import { PackageList } from "./PackageList";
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
import type { ProductIntent } from "../product-control";

/* What the Connections page holds, in the order it holds it. Apps and data
   first because that is what somebody came for; skills and packages after,
   because they are things an agent carries rather than places it reaches.

   The first group is named for what is in it rather than for the page it is
   on. "Connections" is the whole page; "Apps & data" is the part of it that is
   Slack and Drive and a folder. */
/* The three tabs of the Connections page. They are a nav and not three
   stacked groups because a stack asks you to scroll to the bottom before you
   learn that Skills exists. Three labels and three counts on one line say it
   at a glance, and the page under them is short enough to read.

   There was a fourth, Toolkits. It held saved rules about connections you
   already had, which is the same question this page answers by opening a
   connection or an agent, so it asked it twice and answered it in a third
   place. */
const TABS: { key: SectionKey; label: string }[] = [
  { key: "connections", label: "Apps & data" },
  { key: "skills", label: "Skills" },
  { key: "packages", label: "Packages" },
];

/* The two tabs of the Models page. A provider is a place you are on; a model is
   a thing standing on it. They were one list two deep, which meant the page
   said fourteen and showed six. */
const MODEL_TABS: { key: "providers" | "models"; label: string }[] = [
  { key: "providers", label: "Providers" },
  { key: "models", label: "Models" },
];

export function Connect({ shadow, run, ready, stage, layout, box, still, onHealth, onStart, projectionWorld, readOnly = false, accountWho, onSignInAction, onSignOutAction, onProductIntent, desktop = false }: {
  shadow: string;
  run: number;
  ready: boolean;
  /** Which of the fifteen written states the window is standing in. */
  stage: Stage;
  layout: Layout;
  /** The window as it actually is. Nothing here is drawn against a fixed size. */
  box: Box;
  /** No morphs at all, either because the scenario says so or because the
   *  machine does. */
  still: boolean;
  /** Where a start or a stop lands. Connect itself is the window's business,
   *  not this canvas's, so the change is handed up. */
  onHealth: (health: Health) => void;
  /** Start Connect, which is the window coming up again rather than a page
   *  about coming up. Owned by the shell, because the boot animation is. */
  onStart: () => void;
  projectionWorld?: World;
  readOnly?: boolean;
  accountWho?: Who | null;
  onSignInAction?: () => void;
  onSignOutAction?: () => void;
  onProductIntent?: (intent: ProductIntent) => void;
  desktop?: boolean;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  /* The name of the one thing whose settings are on screen. Null means the
     list. A mark on the canvas and a row in the list both set it, so the same
     click always lands in the same place. */
  const [detail, setDetail] = useState<string | null>(null);
  /* The usage page keeps the same idea: what you have gone into, and how far
     back you are looking. */
  /* Which of the four Connections tabs is showing. It is remembered while the
     window is open, so coming back from a skill's page lands on Skills. */
  const [tab, setTab] = useState<SectionKey>("connections");
  /* Which of the two Models tabs is showing. Providers first, because a model
     you do not have comes from a place you have not added yet. */
  const [mTab, setMTab] = useState<"providers" | "models">("providers");
  /* The catalogue, once it has been fetched. It is over half of everything
     this app ships, so it arrives when the Apps and data tab is first looked
     at rather than when the window opens. */
  const [shop, setShop] = useState<Shop | null>(null);
  const [noShop, setNoShop] = useState(false);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [range, setRange] = useState<Range>(RANGES[2]!);
  /* The three lenses swung out of the usage button. */
  const [fan, setFan] = useState(false);
  /* Everything Connect knows. Every button that promises a change changes this,
     so the window tells one story afterwards. */
  const [world, setWorld] = useState<World>(() => projectionWorld ?? worldFor(stage));
  /* Signing in is a fact about the window, not a gate on it, so it lives here
     beside the rest of the state and changes nothing else when it changes. */
  const [mood, setMood] = useState<AccountMood>(() => moodOf(stage.signed, stage.account));
  const signed = signedOf(mood);
  const [flow, setFlow] = useState<Running | null>(null);
  /* Which field on which thing is standing open under its own line: the keys of
     a provider, the accounts of a connection, the actions it carries. It holds
     the name as well as the field, so walking to another thing folds it away
     and only one of them is ever open. */
  const [deep, setDeep] = useState<string | null>(null);

  const isOpen = open !== null;
  /* A flow can start from the canvas, so the window folds into the spine for a
     flow as well as for a section. */
  const spine = isOpen || !!flow;
  const usage = open === "usage";
  const account = open === "account";
  const doctor = open === "diagnostics";
  const worries = open === "attention";
  /* Everything that wants the user, counted in one place. The bell and the
     page it opens read the same list, so a badge saying three can never open
     onto four. */
  /* The waiting requests stand in the same band as everything else that wants
     you. They are seeded, but what each one says is read off the world now:
     an account disconnected since it asked reads as a thing that changed
     rather than as a thing to approve. */
  /* Composed in one place and ordered by one rule, so where a Connect-wide
     fault stands does not depend on which half of the list was written
     first. */
  const wants = orderWants([...askAttends(world), ...worriesOf(stage), ...accountWorry(mood, world)]);
  /* The pages with no circle on the canvas. None of them is a section, so none
     of them may be read as one. */
  const loose = usage || account || doctor || worries;
  const index = NAV.findIndex((n) => n.key === open);
  const section = sectionOf(open);
  const body = world[section.key];

  /* Skills and packages are tabs on Connections, not pages. One of them can
     still be the open section, because a skill's own settings need
     to know which section it belongs to. What must not happen is that section
     drawing a list: removing a skill left the reader on a second, plainer
     list of the same things, under a heading nothing else leads to. */
  useEffect(() => {
    if (detail !== null || open === "connections") return;
    if (!TABS.some((t) => t.key === open)) return;
    setTab(open as SectionKey);
    setOpen("connections");
  }, [open, detail]);
  const thing = detail && !loose ? findThing(world, section.key, detail) : null;
  const trail = thing ? trailOf(section.key, thing, stage.usage) : null;

  /* Changing scenario is changing machine. Everything the window was standing
     in belongs to the old one, so it is all put down at once rather than half
     carried over. */
  useEffect(() => {
    setWorld(projectionWorld ?? worldFor(stage));
    setMood(moodOf(stage.signed, stage.account));
    /* A scenario about one thing opens that thing. Hunting for the row a
       state is about, in a list of fifteen, is work the scenario already
       knows the answer to. */
    setOpen(stage.shows?.key ?? stage.opens ?? null);
    setDetail(stage.shows?.name ?? null); setSpot(null); returnFocus.current = null; setFlow(null);
    setMenu(false); setZoom(null); setPast([]); setFuture([]);
    /* A scenario whose whole point is one way out of Connect opens that way
       out, rather than making a reviewer find the menu and pick the branch
       again for every one of them. */
    if (stage.removing) {
      const built = lifecycleFlow("Remove Connect", { as: stage.removing });
      setFlow({ step: 0, ...built, value: {} });
    }
  }, [stage, projectionWorld]);

  /* Where you have been, and where you were before you came back. Every step in
     remembers the place it left, so every step in has a step back. Going
     anywhere new forgets the way forward, the way a step off a path forgets the
     rest of the path. */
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

  /* Going into a thing from the canvas opens its section first, so the spine,
     the header and the back way out are all already in place. */
  const openThing = (key: SectionKey, name: string) => go({ open: key, detail: name, spot: null });
  const openList = (key: string) => go({ open: key, detail: null, spot: null });
  /* Whether what is open was opened from the catalogue, and so stands over it
     rather than instead of it. */
  const [sheet, setSheet] = useState(false);
  const offerModel = (name: string, offer: string[] | "all" | null) => setWorld((w) => offerIn(w, name, offer));
  const homeKey = (name: string, tail: string) => setWorld((w) => homeKeyIn(w, name, tail));
  const setTurn = (name: string, turn: Turn) => setWorld((w) => turnIn(w, name, turn));
  const rotateKey = (name: string) => setWorld((w) => rotateIn(w, name));
  const dropKey = (name: string, tail: string) => setWorld((w) => dropKeyIn(w, name, tail));
  const setRule = (name: string, area: string, act: string | null, rule: Rule) =>
    setWorld((w) => ruleIn(w, name, area, act, rule));
  /* The way back the other way: from one thing's settings into the whole story
     of that thing on the usage page. */
  const openUsage = (goes: Spot) => { setFan(false); go({ open: "usage", detail: null, spot: goes }); };

  const holdFan = useHold(setFan);

  /* Everything to do with apps and data is on the Apps and data tab, which
     means the catalogue is too. It is fetched the first time somebody stands
     there and never again. */
  const wantsShop = open === "connections" && tab === "connections" && (!detail || sheet);
  /* The models catalogue is a grid of cards too, so it takes the same wide
     page. It holds no prose, and prose is the only thing PAGE_MAX protects. */
  const wantsPlaces = open === "models" && mTab === "providers" && (!detail || sheet);
  /* What you hold, as one string. A service you just added is a service the
     catalogue may no longer offer, so the shelves are counted again when this
     changes and not on any other render. Without it the row you added stands
     in the catalogue and in your own list at once, under one name. */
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
      /* The catalogue is a file of its own, fetched on the way in, so it can
         fail to arrive. Sitting on "Reading the catalogue" for ever is the
         window promising something it stopped waiting for. There is no asking
         again from here: the browser keeps a module that failed to load and
         hands the same failure back, so a reload is the only way, and the box
         says so rather than offering a button that would do nothing. */
      () => { if (live) setNoShop(true); },
    );
    return () => { live = false; };
  }, [wantsShop, held, world]);

  /* What you have already connected, as rows the catalogue can be searched
     with. The ones this Mac found but nobody signed in to are left out: the
     catalogue is already carrying those under "Local". */
  const mine = listOf(world, "connections").filter((r) => !r.idle)
    /* A row you hold says how it stands where a row you do not says what it is
       for, because by the time you have one you know what it is for. */
    .map((r) => ({
      ...r,
      got: true,
      show: titleOf(r),
      note: r.state,
      said: underOf(r),
    }));

  /* The catalogue less what you now hold. The count above is fetched again when
     that changes, but a fetch takes a turn and the world changes on this one,
     so the row you just added would stand in both lists for one frame, under
     one name. This drops it on the frame it is added. */
  const stock = useMemo(() => {
    if (!shop) return [];
    const got = new Set(mine.map((r) => r.name));
    return shop.options.filter((o) => !got.has(o.name));
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [shop, held]);

  /* The places you are already on, and the rest of the catalogue. The same
     split the Apps and data tab makes, made here without a fetch: the model
     providers are a list of forty, not of thousands, so they ship with the
     app and are read straight off the shelf. */
  const places = marksOf(world, "models")
    .map((p) => ({ ...p, got: true, note: p.state, said: p.meta || p.state }));
  /* Every place, on the shelf it belongs to, whether you are on it or not. A
     place you hold used to leave its shelf, which is right across two thousand
     services and wrong across forty: a shelf called Labs with no OpenAI on it
     reads as a list that never had one. It stands there wearing the connected
     word and carrying the manage menu instead. */
  const allPlaces = useMemo(() => {
    const got = new Map(places.map((p) => [p.name, p]));
    const shop = PROVIDERS
      .filter((p) => p.name !== CUSTOM.name)
      /* The line under the name on a card: how it lets you in, and how much it
         puts on your shelf. A place has no paragraph about itself the way a
         service does, and inventing one would be us writing it. A place you
         hold says what it is doing for you instead. */
      .map((p) => {
        const mine = got.get(p.name);
        return mine
          ? { ...p, ...mine, aisle: p.aisle }
          : { ...p, said: p.found ? `${p.note} · ${p.found} models` : p.note };
      });
    /* A place added by its own address stands on no shelf, so it is kept at
       the head of the list where the search box can still reach it. */
    const own = places.filter((p) => !PROVIDERS.some((s) => s.name === p.name));
    return [...own, ...shop] as unknown as Option[];
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [places.map((p) => `${p.name}:${p.state}`).join("|")]);

  /* A shelf holds what it always held, because nothing leaves it. */
  const placeShelves = MODEL_AISLES;

  /* What can be done to a provider you are already on. The same two lines the
     pill on the other page carries, because the same gesture on the same kind
     of thing has to give the same menu. */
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

  const productionAdd = (key: "models" | "connections") => {
    if (!readOnly || !onProductIntent) return false;
    onProductIntent(key === "models" ? { kind: "add_model" } : { kind: "add_tool_source" });
    return true;
  };
  const modelIntent = (option: Option): ProductIntent => ({
    kind: "add_model",
    provider: option.name,
    ...(typeof option.address === "string" ? { endpoint: option.address } : {}),
    label: option.name,
  });
  const toolIntent = (option: Option): ProductIntent => {
    if (option.manual === true) return { kind: "add_tool_source" };
    const protocol = option.kind === "MCP over HTTP" ? "mcp"
      : option.kind === "OpenAPI 3.0" || option.kind === "OpenAPI 3.1" ? "openapi"
        : option.kind === "GraphQL" ? "graphql"
          : option.kind === "Google Discovery" ? "discovery" : undefined;
    return protocol
      ? { kind: "add_tool_source", protocol, ...(typeof option.address === "string" ? { source: option.address } : {}), label: option.name }
      : { kind: "add_tool_source", label: option.name, unavailableReason: option.kind === "Command line" ? "Command line sources are not supported by the current Product Control command." : "This catalogue entry does not carry a Product Control protocol mapping." };
  };
  const connectionControl = readOnly && onProductIntent
    ? (kind: "reauthorize" | "disconnect", thing: Thing) => {
      if (!thing.control) return;
      onProductIntent({ kind, ...thing.control, label: thing.name });
    }
    : undefined;
  const agentIntent = (thing: Thing, requested?: "attach" | "detach" | "update"): ProductIntent => {
    const control = thing.agentControl;
    if (!control) return { kind: "agent_action", command: "attach", agentId: "", label: thing.name, unavailableReason: "Connect did not report an owner identity for this agent." };
    if (!control.supported) return { kind: "agent_action", command: "attach", agentId: control.agentId, label: thing.name, unavailableReason: "This detected agent is not supported by the current Connect owner." };
    const command = requested ?? (control.updateAvailable ? "update" : control.attached ? "detach" : "attach");
    if (command === "attach" && !control.installed) return { kind: "agent_action", command, agentId: control.agentId, label: thing.name, unavailableReason: "Connect can only attach an agent after its owner reports it installed." };
    return { kind: "agent_action", command, agentId: control.agentId, label: thing.name };
  };
  const agentControl = readOnly && onProductIntent ? (thing: Thing, command?: "attach" | "detach" | "update") => onProductIntent(agentIntent(thing, command)) : undefined;
  const openWorkbench = (selected?: Thing) => {
    if (!onProductIntent) return;
    const candidates = (selected ? [selected] : world.agents.marks).flatMap((thing) => thing.agentControl?.attached && thing.agentControl.workbenchEligible
      ? [{ agentId: thing.agentControl.agentId, label: thing.name }] : []);
    onProductIntent(!desktop
      ? { kind: "workbench_open", unavailableReason: "Opening a Workbench needs Connect Desktop." }
      : candidates.length ? { kind: "workbench_open", candidates }
        : { kind: "workbench_open", unavailableReason: "No attached agent is currently compatible with the local Workbench." });
  };

  /* A provider picked from the catalogue has already answered the flow's first
     question, so the panel opens on the second one. */
  const addPlace = (o: Option) => {
    if (readOnly) { onProductIntent?.(modelIntent(o)); return; }
    setMenu(false);
    setZoom(null);
    setSheet(true);
    const built = addModelFlow(world, stage.check);
    /* The first step is the catalogue, and its `then` is what a picked row
       asks for next. The page has already asked, so the flow opens on the
       answer rather than showing the catalogue again with the row still in
       it. */
    const first = built.steps[0] as PickStep;
    setFlow({
      ...built,
      steps: [...built.steps.slice(0, 1), ...(first.then ? first.then(o) : []), ...built.steps.slice(1)],
      step: 1,
      value: { provider: o },
    });
  };

  /* One place decides what a section's action opens, because the node on Home
     and the button on the list page are the same promise made twice. */
  const addFlow = (key: SectionKey): Flow | Promise<Flow> =>
    key === "models" ? addModelFlow(world, stage.check)
      : key === "connections" ? addConnectionFlow(world)
        : key === "agents" ? attachAgentFlow(world, stage.agent, !!stage.limited)
          : key === "skills" ? enableSkillFlow(world, stage.skill, !!stage.limited)
            : installPackageFlow(world);

  /* The application menu. Host rows are kept and disabled in a browser rather
     than dropped, so a browser never quietly claims to be the app and nobody
     hunts for a button that is only unavailable. */
  const menuActions = menuFor(stage.health, signed, stage.who);
  const actions = readOnly && !desktop
    ? menuActions.map((action) => action.host && action.label !== "Stop Connect" ? { ...action, off: "Available in Connect Desktop." } : action)
    : limitTo(menuActions, !readOnly && !!stage.limited);

  /* A thing that needs you carries the one action that settles it. Where it
     leads is written on the item, so this does not have to know what any of
     them mean. */
  const onAttend = (item: Attend) => {
    if (readOnly && item.controlApproval) { onProductIntent?.({ kind: "resume_approval", ...item.controlApproval }); return; }
    if (readOnly && item.controlAction === "workbench_update") { onProductIntent?.(desktop ? { kind: "workbench_update" } : { kind: "workbench_update", unavailableReason: "Updating the Workbench needs Connect Desktop." }); return; }
    /* A waiting request is answered where it stands. Sending somebody to the
       connection page to find it would be Connect knowing which account is
       asking and making them look for it. */
    const ask = askById(world, item.id);
    if (ask) { start(approveFlow(world, ask)); return; }
    /* The update is a review, not a page, so its row opens the review. It is
       still one item in the one list of things that want you. */
    if (item.to?.open === "update") { start(updateFlow(stage)); return; }
    if (item.to) go({ open: item.to.open, detail: item.to.detail ?? null, spot: null });
  };

  /* The one action a fault names. Starting is the window coming up again
     rather than a flow, which is why it is the one recovery with no steps. */
  const recover = (run: string | undefined) => {
    if (!run) return;
    if (run === "start") { onStart(); return; }
    const built = recoverFlow(run);
    if (built) start(built);
  };

  /* Most flows are built the moment you ask for one. The catalogue has to
     fetch the registry first, so a flow is allowed to arrive late. The panel
     opens when it does, and the spine folds straight away either way, so the
     click is never silent. */
  const start = (built: Flow | Promise<Flow>) => {
    if (readOnly) return;
    returnFocus.current = document.activeElement as HTMLElement | null;
    setMenu(false);
    setZoom(null);
    void Promise.resolve(built).then((flow) => setFlow({ step: 0, ...flow, value: { ...flow.seed } }));
  };

  /* An agent picked from the Agents page has already answered the flow's first
     question, the same way a provider or a service does. Its `then` writes the
     install steps for one that is not here yet, so fetching it and attaching it
     are one line of questions rather than two errands.

     It runs on the page rather than over the catalogue, unlike a provider or a
     service, because what it makes leaves the catalogue: going back to a shelf
     the row is no longer on shows the change by subtraction. It lands on the
     agent instead. */
  const getAgent = (o: Option) => {
    if (readOnly) {
      onProductIntent?.({ kind: "agent_action", command: "attach", agentId: "", label: o.name, unavailableReason: "This catalogue agent has not been detected by Connect, so no owner command can be prepared." });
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

  /* A service picked from the page has already answered the flow's first
     question, so the panel opens on the second one. Anything else would show
     you the catalogue again with the row you just picked still in it. */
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

  /* Opening a thing from the catalogue is not travel, so it pushes no history
     and takes nothing off the screen. */
  const openSheet = (name: string) => { setDetail(name); setSheet(true); };
  const shutSheet = () => { setSheet(false); setFlow(null); setDetail(null); };
  /* Leaving the sheet for a real page means the sheet has done its job. */
  const fromSheet = (run: () => void) => { setSheet(false); setFlow(null); run(); };

  const hands = { world, openSheet, holdSheet: () => setSheet(true), start };
  const deedsFor = (o: Option) => readOnly
    ? (o.got ? [{ name: "Manage", run: () => openSheet(o.name) }] : null)
    : deedsForOption(hands, o);
  const forGroup = (head: string, rows: Thing[]) => readOnly ? [] : deedsForGroup(hands, head, rows);

  const runAction = (action: Action) => {
    if (action.off) return;
    if (action.go) { openList(action.go); return; }
    /* Starting has no questions to ask and nothing to warn about, so it opens
       no flow: the window plays its own boot in place. */
    if (readOnly && (action.start || action.run === "Stop Connect" || action.run === "Restart Connect")) {
      const lifecycle = action.start ? "start" : action.run === "Stop Connect" ? "stop" : "restart";
      setMenu(false);
      onProductIntent?.({ kind: "lifecycle", action: lifecycle, ...(!desktop && lifecycle !== "stop" ? { unavailableReason: "Starting and restarting require Connect Desktop." } : {}) });
      return;
    }
    if (readOnly && action.run === "Remove Connect") {
      setMenu(false);
      onProductIntent?.({ kind: "lifecycle", action: "stop", unavailableReason: "Removing Connect is not bound to Product Control in this UI yet." });
      return;
    }
    if (action.start) { setMenu(false); onStart(); return; }
    if (action.run) start(lifecycleFlow(action.run, { fails: stage.restartFails }));
  };

  /* Leaving a step that ended badly. Nothing the flow promised is written,
     because none of it happened, but the machine is left where the failure
     left it: an update whose restart failed leaves Connect stopped, and Home
     says Stopped. Closing the panel over a Connect the header still calls
     running would be the window telling a comfortable lie. */
  const quitFlow = (done: Running) => {
    if (done.becomes) onHealth(done.becomes);
    setFlow(null);
  };

  /* A flow ends by writing what it promised and putting you where the change
     can be seen. */
  const endFlow = (done: Running, value: Values) => {
    if (done.becomes) onHealth(done.becomes);
    const landing = done.end ? done.end(world, value) : null;
    /* The one flow that ends an account says so on the way out, so signing
       out is the same single change as everything the flow did to the world.
       A second press somewhere else would be a second way to sign out. */
    if (landing?.signs) setMood(landing.signs);
    if (landing) {
      setWorld(landing.world);
      /* A flow run over the catalogue goes back to the catalogue. What it
         changed is already showing in the row behind it, so putting the reader
         somewhere else would only be taking the list away twice. */
      if (!sheet) {
        if (landing.land !== undefined) setDetail(landing.land);
        /* The window has to open on what the flow just made, not merely
           remember it. A flow that named its section is taken at its word.
           The rest are found by looking for the thing itself, because a flow
           that forgot to say used to write the provider and leave the reader
           on Home, holding a change nobody could see. */
        const holds = typeof landing.land === "string"
          ? SECTION_KEYS.find((k) => findThing(landing.world, k, landing.land as string))
          : undefined;
        const into = done.section || holds;
        if (into) setOpen(into);
      }
    }
    setFlow(null);
    /* A flow started from a panel goes back to that panel. It was opened to
       change one line, and the line is on the panel; closing the whole sheet
       would take the thing away to show you a change to it. A flow that gave
       the thing back has no panel left, and one run over the catalogue never
       had one. */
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

  /* Back means one step, and a step is whatever you are standing in. In a flow
     it is the question before this one, and the last one out closes the flow.
     Everywhere else it is the page before this one. One word, one arrow, one
     gesture, so the arrow and the swipe can never disagree. */
  const stepBack = () => { if (flow) outFlow(); else back(); };
  const stepOn = () => { if (!flow) ahead(); };
  const canBack = !!flow || past.length > 0;
  const canOn = !flow && future.length > 0;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      /* Escape unwinds one step at a time: flow, what you went into, then the
         section itself. */
      if (event.key === "Escape") {
        setMenu(false);
        if (flow) { outFlow(); return; }
        if (past.length) { back(); return; }
        if (spot) { setSpot(null); return; }
        if (detail) setDetail(null); else setOpen(null);
        return;
      }
      const hit = HITS[event.key];
      if (hit) openList(hit);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /* The two ways out of a page, kept where the gesture below can always reach
     the newest pair. The gesture is bound once and for the life of the window,
     so what it counts is never thrown away by a redraw. */
  const ways = useRef({ back: stepBack, ahead: stepOn });
  ways.current = { back: stepBack, ahead: stepOn };

  /* A two finger swipe right is the same word as the arrow, and a swipe left is
     the way forward again. The page holds the gesture itself, so the browser
     never walks off the app. */
  useEffect(() => {
    let sum = 0;
    let deaf = false;
    let rest: ReturnType<typeof setTimeout> | null = null;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      event.preventDefault();
      if (rest) clearTimeout(rest);
      /* One swipe is one step. A trackpad keeps throwing the tail of the
         gesture long after the fingers have lifted, so once a step is taken the
         page stays deaf until the wheel has been quiet. Without this the tail
         of a single swipe walks the whole way home. */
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

  /* The wordmark is anchored, not laid out. On the canvas it hangs from the
     centre line under the mark; opened, it slides beside the small mark and
     becomes the window header. left plus a translate interpolates cleanly
     between the two, so the letters never jump. Opened it starts on the same
     left edge as the section title below it, so the header and the document
     read off one line. */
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

      {/* the mark rides on top of the core and travels with it */}
      <div
        style={{
          position: "absolute", zIndex: 3, pointerEvents: "none",
          left: markPos.left, top: markPos.top,
          transition: "left var(--move) var(--ease), top var(--move) var(--ease)",
        }}
      >
        <Mark size={markSize} run={run} />
      </div>

      {/* Ethnocentric ships one cut, so the second line lightens with a
          different face rather than a weight that does not exist. */}
      <span className={`wordmark${spine ? " left" : ""}`} style={{ ...wordStyle, opacity: ready ? 1 : 0 }}>
        <span className="wm-name">Enclavis</span>
        <span className="wm-sub">Connect</span>
      </span>

      {/* The count of everything that wants you, in the corner of the product
          rather than in the browser bar above it. It stays put whether Home is
          up or a page is open, because a blocked install is worth knowing about
          from wherever you happen to be standing. */}
      <div className="crown" style={{ opacity: ready ? 1 : 0 }}>
        <Bell list={wants} open={worries} onOpen={() => openList("attention")} />
      </div>

      <Home
        world={world} layout={layout} box={box} stage={stage} wants={wants}
        /* The menu opens as a column down the left, over where the nodes sit.
           Two readable things in one place are one unreadable thing, so Home
           steps back while it is open. */
        shown={ready && !spine && !menu} still={still} shadow={shadow}
        zoom={spine ? null : zoom} hover={hover}
        setZoom={setZoom} setHover={setHover}
        onThing={openThing} onList={openList}
        onAct={(key) => {
          if (key === "models" || key === "connections") {
            if (productionAdd(key)) return;
          }
          if (key === "agents" && readOnly) { openList("agents"); return; }
          start(addFlow(key));
        }}
        onAttend={onAttend}
        onStart={onStart}
        onUpdate={() => start(updateFlow(stage))}
        onBench={() => { setMenu(false); setZoom(null); if (readOnly) openWorkbench(); else start(pickBenchFlow(world, stage.agent, !!stage.limited)); }}
      />

      {/* The opened section reads as a calm document beside the spine. Its
          title line sits on the centre of the first rail button, so the spine
          and the document share one horizon. */}
      {/* The page under Home stays mounted so the morph has something to move
          to, which also leaves it on the tab path. A page nobody can see is a
          page nobody should be able to reach by keyboard, so while Home is up
          the whole body is inert. */}
      <div
        inert={!spine}
        className={`body ${spine ? "in" : "out"}`}
        /* A page takes the room it is given, up to the width past which a line
           of text is crossed rather than read. The catalogue is exempt: it
           holds no prose, only a grid, and a grid answers a wider window with
           another column. Both leave the same gutter on the right, because the
           way forward stands in it. */
        style={{
          left: RAIL + 32, top: 103,
          width: Math.min(box.w - RAIL - 84, wantsShop || wantsPlaces ? PAGE_WIDE : PAGE_MAX),
          height: box.h - 129, zIndex: 1,
        }}
      >
        {/* The way back sits in the gutter, level with the title, off the page
            it belongs to. Every page and every step of every flow has one,
            because being deep in something is exactly when you want the way out
            in the same place it always is. */}
        {canBack ? <button className="back" title="Back" onClick={stepBack}>{ICONS.back}</button> : null}
        {/* The way forward is only there once you have come back, so the gutter
            is empty until it has something to say. */}
        {canOn ? <button className="back on" title="Forward" onClick={stepOn}>{ICONS.twist}</button> : null}

        {flow && !sheet ? (
          <FlowPanel flow={flow} onSet={setFlow} onOut={outFlow} onShut={() => setFlow(null)} onQuit={quitFlow} onEnd={endFlow}
            onGo={(key) => start(addFlow(key as SectionKey))} shadow={shadow} />
        ) : account ? (
          <AccountDoor
            mood={mood} world={world} setMood={setMood} setWorld={setWorld} start={start}
            who={accountWho}
            onSignInAction={onSignInAction}
            onSignOutAction={onSignOutAction}
            onThing={(key, name) => go({ open: key, detail: name, spot: null })}
          />
        ) : worries ? (
          <div className="panel" key="attention">
            <div className="body-top"><h3>Needs you<span className="count num">{wants.length}</span></h3></div>
            <Attention list={wants} onGo={onAttend} still={still} all />
          </div>
        ) : doctor ? (
          <Diagnostics
            self={selfOf(stage, !!stage.limited)}
            trouble={troubleOf(stage)}
            limited={!!stage.limited}
            onExport={() => start(doctorFlow(stage.doctorFail))}
            onAct={recover}
          />
        ) : usage ? (
          <Usage
            spot={spot} setSpot={(s) => (s ? openUsage(s) : setSpot(null))}
            range={range} setRange={setRange}
            shadow={shadow} mood={stage.usage}
            stopped={stage.health === "Stopped"} offline={!!stage.offline}
            failExport={!!stage.exportFail}
            onSettings={openThing}
            start={start}
          />
        ) : thing && trail && !sheet ? (
          <ThingPanel
            world={world} section={section} thing={thing} trail={trail} shadow={shadow}
            deep={deep} setDeep={setDeep} mood={stage.agent} skillMood={stage.skill} limited={!!stage.limited}
            onList={() => openList(section.key)}
            onModel={(name) => openThing("models", name)}
            onOffer={offerModel} onDropKey={dropKey}
            onHomeKey={homeKey} onTurn={setTurn} onRotate={rotateKey} onRule={setRule}
            onUsage={openUsage} start={start} onConnectionIntent={connectionControl}
            onAgentAction={agentControl}
            onWorkbench={readOnly ? openWorkbench : undefined}
          />
        ) : (
          <div className="panel" key={`l:${section.key}`}>
            <div className="body-top">
              {/* No count beside Connections: the tabs under it carry four,
                  and a fifth number over them would only invite the reader to
                  add the four up and find they disagree. */}
              <h3>{section.key === "connections" || section.key === "models" || section.key === "agents"
                ? section.label
                : <>{section.label}<span className="count num">{countOf(world, section.key)}</span></>}</h3>
              {/* Agents drops its add button for the reason Apps and data
                  does: every agent Connect can look after is already standing
                  on the page under it, so a button that opens the same list
                  again is the list twice. */}
              {section.key === "connections" || section.key === "models"
                || section.key === "agents" ? null : (
                <button
                  className="add"
                  onClick={() => start(addFlow(section.key))}
                >{body.add}</button>
              )}
            </div>
            {/* Connections is one page over three tabs. An app, a skill
                and a package are three answers to one question, which is what
                an agent may reach beyond a model, so they are read in one
                place. Stacking them meant scrolling past nine apps to learn
                that Skills existed at all. Each tab carries its own count and
                its own way of adding, because installing a package is nothing
                like connecting Slack. */}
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
                {/* Apps and data carries no add button, because the whole
                    catalogue is standing on the page under it and a button
                    that opens the same list again is the list twice. */}
                {tab === "connections" ? null : (
                  <button className="add quiet" onClick={() => start(addFlow(tab))}>{world[tab].add}</button>
                )}
              </div>
            ) : null}
            {section.key === "models" ? (
              /* Providers first, because the page used to open on six shelves
                 over a count of fourteen and hide every other place behind the
                 Add button. The catalogue is the page now, the way it is on
                 Apps and data, and the models themselves have a tab rather
                 than a fold. */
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
                />
              )
            ) : section.key === "connections" ? (
              /* Apps and data is the whole of apps and data: what you have
                 connected, and then every service you could connect, shelf by
                 shelf. Keeping the catalogue behind a button meant the page
                 answered "what can Connect reach" with nine rows and a full
                 stop. The other two tabs are lists, because a skill or a
                 package has no catalogue of thousands behind it. */
              tab === "connections" ? (
                <Browse
                  key="shop"
                  /* Your own connections are searched alongside the catalogue,
                     because a page called Apps and data that answers "GitHub"
                     with nothing by that name is lying to you. They stand on no
                     shelf, so they show up only when you type, and picking one
                     opens it rather than offering to add it again. */
                  /* Your own stand here whether the catalogue arrived or not.
                     They used to wait for it, so a slow read, or one that
                     never came, answered a page called Apps and data with
                     nothing by that name while nine things sat connected. */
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
                    /* What you already have, as a list rather than the strip of
                       faces this was. The strip read well and said nothing: the
                       state of each connection lived in a tooltip, which is not
                       somewhere a person finds a thing they were not already
                       looking for, and two Gmails in it both said Gmail.

                       On a first run there is nothing here at all, and a
                       heading over an empty list saying zero is the page
                       telling you what you do not have. The catalogue under it
                       is the invitation, so the heading simply is not there. */
                    <section className="shelf">
                      <div className="shelf-top">
                        <h4>Connected<span className="count num">{countOf(world, "connections")}</span></h4>
                      </div>
                      <LinkList list={listOf(world, "connections")} onOpen={openSheet} forGroup={forGroup} />
                    </section>
                  ) : null}
                />
              ) : tab === "skills" ? (
                /* Skills carry five facts per row rather than two, so they get
                   the same two column shelf the agents do. */
                <SkillList
                  world={world}
                  onSkill={(name) => openThing("skills", name)}
                  onDeed={(row) => {
                    const deed = skillDeed(world, row, stage.skill, (t) => enableNamedFlow(world, t.name, stage.skill));
                    if (deed) start(deed.flow());
                  }}
                  onAdd={(name) => start(enableNamedFlow(world, name, stage.skill))}
                />
              ) : tab === "packages" ? (
                /* Packages carry a state, a source and often a thing they are
                   waiting for, so they get the same shelf a skill does, sorted
                   by what each row needs somebody to do. */
                <PackageList
                  world={world}
                  onPack={(name) => openThing("packages", name)}
                  onDeed={(row) => {
                    const deed = packDeed(row);
                    if (!deed) return;
                    if (deed.kind === "recover") start(packRecoverFlow(world, row));
                    else if (deed.kind === "update") start(packUpdateFlow(world, row));
                    else openThing("packages", row.name);
                  }}
                  onAdd={(name) => start(installPackageFlow(world, name))}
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
                /* The row's button and the button on the agent's own page run
                   the same flow, worked out in the same place, so a row can
                   never offer something the page then refuses. */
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

      {/* Adding, managing or reading a service opens over the catalogue rather
          than in place of it, so the shelf you were three rows down is still
          there when you are done. */}
      {sheet ? (
        <Sheet
          label={flow ? flow.title : detail || "Connection"}
          onBack={flow && flow.step > 0 ? outFlow : undefined}
          onClose={shutSheet}
        >
          {flow ? (
            <FlowPanel flow={flow} onSet={setFlow} onOut={outFlow} onShut={() => setFlow(null)} onQuit={quitFlow} onEnd={endFlow}
            onGo={(key) => start(addFlow(key as SectionKey))} shadow={shadow} />
          ) : thing && trail ? (
            <ThingPanel
              world={world} section={section} thing={thing} trail={trail} shadow={shadow}
              deep={deep} setDeep={setDeep} mood={stage.agent} skillMood={stage.skill} limited={!!stage.limited}
              onList={shutSheet}
              onModel={(name) => fromSheet(() => openThing("models", name))}
              onOffer={offerModel} onDropKey={dropKey}
              onHomeKey={homeKey} onTurn={setTurn} onRotate={rotateKey} onRule={setRule}
              onUsage={(goes) => fromSheet(() => openUsage(goes))}
              start={start} onConnectionIntent={connectionControl}
              onAgentAction={agentControl}
              onWorkbench={readOnly ? openWorkbench : undefined}
            />
          ) : null}
        </Sheet>
      ) : null}

      {/* What used to be a corner line naming a daemon and a PID now lives on
          the diagnostics page, with the port and the records path beside it.
          That is where somebody goes when something is wrong; it is not what
          somebody is told when nothing is. */}
      <p
        className={`hint${spine || menu || !ready || wants.length || stage.update || stage.progress !== undefined || stage.health === "Stopped" ? " fade-out" : ""}`}
        style={{ top: box.h - 26 }}
      >
        Click a circle to open it. Press Escape to come back.
      </p>
    </div>
  );
}
