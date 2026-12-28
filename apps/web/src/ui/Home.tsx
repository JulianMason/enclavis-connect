import { nudgeOf } from "../data/stages";
import { canOpenPane } from "../data/agent-state";
import { homeCount, homeMarks, listOf, marksOf } from "../data/world";
import { SECTION_KEYS, type Attend, type SectionKey, type Stage, type Thing, type World } from "../data/types";
import { Attention } from "./Attention";
import { Face } from "./Cluster";
import { ICONS } from "./icons";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "./Menu";
import { useWorkspaces } from "./workspaces-live";
import { WorkspaceMarks } from "../product-control/Workspaces";
import { FolderPath } from "./FolderPath";
import { useHolds } from "../product-control/Holds";
import { onLan } from "../product-control/transport";
import { Recent, type RecentRead } from "./Recent";
import { FirstRun, setUpWants } from "./FirstRun";
import { CopyName } from "./Note";
import { EnclavisEntry, PhoneEntry, linkedToEnclavis, usePhones } from "./Phone";
import { LinkFirst, Linked } from "./Companion";
import type { Option } from "../flows/types";
import type { EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { checkingAccess, currentSetup, findNow, modelAttachment, reviewAttachment, setUpNow, ticked, useSetUp, waitingForAccess } from "../product-control/setup-run";
import { useEffect, useRef, useState, type ReactNode } from "react";

/** The four sets you own, in the order the sidebar lists them. */
const CIRCLES: readonly { key: SectionKey; label: string }[] = [
  { key: "models", label: "Models" },
  { key: "agents", label: "Harnesses" },
  { key: "connections", label: "Connections" },
  { key: "skills", label: "Skills" },
];

/* Home is the same shape on the first launch and the thousandth: the four sets,
   what wants you, and what ran last. A broken Connect says so in one line. */
const SAMPLE = "Suggest three ways to make a meeting shorter. Use one sentence each.";
/* Set when the person skips or finishes the first run, so it does not take the window again. */
const LEFT = "connect.setup.left";
const PROMPT_HIDDEN = "connect.setup.prompt-hidden";
/* Set when the person chooses Connect on its own, so the first screen does not offer the link again. */
const OWN = "connect.setup.own";
/* Set for this window once the person asks for the full Connect while linked. */
const FULL = "connect.companion.full";
const kept = (store: () => Storage, key: string): boolean => { try { return store().getItem(key) === "1"; } catch { return false; } };
const keep = (store: () => Storage, key: string): void => { try { store().setItem(key, "1"); } catch { /* kept for this visit */ } };

export function Home({
  world, stage, account, wants: theirs, still, onList, onAct, onAttend, onStart, onUpdate, updates, onBench, onSession, onWorkspace, recent, unused, onPlace, onRefresh, onHarness,
}: {
  world: World;
  stage: Stage;
  account?: EnclavisAccountSnapshotV1;
  wants: Attend[];
  still: boolean;
  onList: (key: string) => void;
  onAct: (key: SectionKey) => void;
  onAttend: (item: Attend) => void;
  onStart: () => void;
  onUpdate: () => void;
  /** The Settings Updates row, for the companion. */
  updates?: ReactNode;
  onBench: () => void;
  onSession?: (thing: Thing) => void;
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
  const hasModel = listOf(world, "models").some((row) => row.modelControl?.enabled && row.state === "Ready" &&
    (row.modelControl.authorityId !== "enclavis" || account?.state === "ready"));
  const needsProvider = !hasModel && world.models.marks.length > 0;
  const harness = agents.find((thing) => thing.agentControl?.attached && thing.pane === "certified");
  const snapshot = useSetUp();
  const current = stage.health === "Ready" && !paused && !stage.stale;
  const setUp = onPlace && current ? currentSetup(snapshot, agents, account) : snapshot;
  const waiting = setUp.lines.some(waitingForAccess);
  const refusal = account?.state === "ready" ? account.channel?.refusal : undefined;
  const allow = current && refusal?.code === "hosted_grant_required" ? setUp.lines.filter(waitingForAccess).flatMap(line => {
    const thing = line.agentId ? thingOf(line.agentId) : undefined;
    const app = thing?.agentControl;
    return thing && modelAttachment(thing) && app?.attachmentId && app.enclavisModels === "waiting" && app.modelAttached === false && line.check && line.check.generation === app.generation &&
      line.check.attachmentId === app.attachmentId && refusal.attachmentIds.includes(app.attachmentId) ? [line.label] : [];
  }) : [];
  const pendingAccess = waiting || agents.some(({ agentControl }) => agentControl?.attached && agentControl.enclavisModels === "waiting");
  const fresh = onPlace !== undefined && !down && (setUp.phase === "running" || !harness || pendingAccess);
  const fixes = onPlace && current ? setUpWants(setUp, hasModel) : [];
  if (onPlace && current) for (const line of setUp.lines.filter(checkingAccess)) {
    const thing = line.agentId ? thingOf(line.agentId) : undefined;
    const app = thing?.agentControl;
    if (line.reason === "attachment_changed") continue;
    if (!thing || !app || !modelAttachment(thing) || (app.enclavisModels ? app.modelAttached !== false : app.modelAttached !== true)) {
      const index = fixes.findIndex(item => item.id === `setup:${line.id}`);
      if (index !== -1) fixes.splice(index, 1);
      fixes.push({ id: `setup:${line.id}`, level: "Waiting", title: `Check ${line.label}`, body: app && !app.attached && !app.needsRepair && !app.needsDetach ? "This app is no longer attached. Review it before attaching again." : "Connect can’t confirm a model connection for this app.",
        act: app ? `Open ${line.label}` : "Open Harnesses", to: { open: "agents", detail: app ? line.label : undefined } });
    }
  }
  const accountNeeded = setUp.lines.some(line => waitingForAccess(line) && !fixes.some(item => item.id === `setup:${line.id}`));
  const wants = [...fixes, ...theirs.filter((want) => !(fresh || !current) || (want.id !== "first-model" && want.id !== "first-harness"))];
  const attend = (item: Attend) => {
    if (item.id.startsWith("setup:")) {
      const id = item.id.slice("setup:".length);
      if (!item.to) { void setUpNow(onRefresh, id); return; }
      const line = setUp.lines.find(line => line.id === id);
      if (item.to.open === "agents" && item.to.detail && onHarness) {
        const thing = line?.agentId ? thingOf(line.agentId) : undefined;
        const app = thing?.agentControl;
        if (!thing || !app) { onList("agents"); return; }
        if (line && checkingAccess(line) && (line.reason === "attachment_changed" || !app.attached && app.generation === 0 && !app.needsRepair && !app.needsDetach)) reviewAttachment(id);
        onHarness(thing.name);
        return;
      }
    }
    onAttend(item);
  };
  /* Until it is skipped or done, the first run is the whole window. A run in progress holds it,
     so its ticks settle in place before Home comes back. */
  const [left, setLeft] = useState(() => { try { return localStorage.getItem(LEFT) === "1"; } catch { return false; } });
  // A hosted reply need not appear in this Mac's usage ledger.
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(PROMPT_HIDDEN) === "1"; } catch { return false; } });
  const hidePrompt = () => { setHidden(true); try { localStorage.setItem(PROMPT_HIDDEN, "1"); } catch { /* hidden for this visit */ } };
  const [held, setHeld] = useState(false);
  const [phones, rereadPhones, phonesFailed] = usePhones();
  const [own, setOwn] = useState(() => kept(() => localStorage, OWN));
  const [full, setFull] = useState(() => kept(() => sessionStorage, FULL));
  /* A newly installed app may appear while setup is away on the Harnesses page.
     Recheck once per new set of apps, never over a run or its recovery steps. */
  const installed = agents.filter(({ pane, agentControl: app }) => pane === "certified" && app?.installed && app.supported && !app.attached && !app.needsDetach);
  const newApps = installed.map((thing) => thing.agentControl!.agentId).filter((id) => !snapshot.lines.some((line) => line.agentId === id)).join(",");
  const canDiscover = !left && !snapshot.error && !waiting && !snapshot.lines.some((line) => line.state === "failed" || line.state === "needs_person");
  const checked = useRef("");
  // Returning from Harnesses remounts Home. A vendor install has no Connect
  // receipt to wake the page, so let an empty guide look once on return.
  const returning = useRef(snapshot.phase === "ready" && !snapshot.lines.some(line => line.kind === "harness"));
  useEffect(() => {
    if (!onPlace || !current || harness || pendingAccess || snapshot.phase === "finding" || snapshot.phase === "running") return;
    const rescan = returning.current;
    returning.current = false;
    if (snapshot.phase === "idle" || (canDiscover && (rescan || newApps && newApps !== checked.current))) {
      checked.current = newApps;
      void findNow();
    }
  }, [onPlace, current, harness, pendingAccess, snapshot.phase, canDiscover, newApps]);
  const leave = () => { setHeld(false); setLeft(true); try { localStorage.setItem(LEFT, "1"); } catch { /* it opens again next launch */ } };
  const back = () => {
    setLeft(false);
    try { localStorage.removeItem(LEFT); } catch { /* nothing kept */ }
    if (current && !fixes.length && !pendingAccess && setUp.phase !== "settled") void findNow();
  };
  const clean = held && harness && !pendingAccess && current && setUp.phase === "settled" && !setUp.error && !setUp.lines.some((line) =>
    line.state === "failed" || line.state === "needs_person" || line.state === "todo" && ticked(line, setUp.flips) ||
    line.state === "done" && line.agentId && !thingOf(line.agentId)?.agentControl?.attached);
  useEffect(() => { if (!clean) return; const done = setTimeout(leave, 1200); return () => clearTimeout(done); }, [clean]);
  const say = stage.health === "Recovering"
    ? "Connect stopped unexpectedly. Nothing was lost."
    : stage.stale
      ? onPlace ? stage.because || "Connect is catching up. Check again before continuing setup." : "Connect has paused itself. Nothing is running until this is settled."
      : paused && !down ? "Paused. Harnesses cannot use Connect." : null;
  /* The pane is offered once: Needs you installs it, Work opens it. */
  const ready = current && marksOf(world, "agents").some((thing) => canOpenPane(thing) && !thing.agentControl?.enclavisModels &&
    !setUp.lines.some((line) => checkingAccess(line) && line.agentId === thing.agentControl?.agentId)) &&
    !wants.some((want) => want.id === "workbench-update" && want.act === "Install");
  const found = installed.length;
  const resume = setUp.phase === "running" ? "Setting up your choices…"
    : found === 1 ? `Connect found ${installed[0]!.name}.`
    : found ? `Connect found ${found} apps.`
    : hasModel ? "Choose an app to use with your models." : "Finish setting up Connect.";
  const nudge = nudgeOf(world);
  const bare = SECTION_KEYS.every((key) => world[key].marks.length === 0);
  const advise = nudge && !wants.length && !down && !paused && !stage.stale && !bare && !fresh;
  const candidates = hasModel && unused && !hidden && current && !setUp.error && setUp.phase !== "running" ? agents.filter((thing) => {
    const app = thing.agentControl;
    return modelAttachment(thing) && app?.attachmentId && !refusal?.attachmentIds.includes(app.attachmentId) && app.modelAttached === true && !app.enclavisModels && canOpenPane(thing) &&
      !setUp.lines.some((line) => line.agentId === app.agentId && checkingAccess(line));
  }) : [];
  const first = (onSession && candidates.find(thing => thing.agentControl?.workbenchEligible)) || candidates[0];
  const flagged = (key: SectionKey) => wants.some((want) => want.to?.open === key);
  // The sidebar contains the Pause switch. Keep it in reach while paused.
  const welcome = onPlace !== undefined && current && !left && (fresh || held && setUp.phase === "settled");
  /* The page that held the focus is gone when Home comes back, so the heading takes it. */
  const top = useRef<HTMLHeadingElement>(null);
  const was = useRef(welcome);
  useEffect(() => { if (was.current && !welcome && document.activeElement === document.body) top.current?.focus(); was.current = welcome; }, [welcome]);
  /* Linked, Connect is the companion; not linked, a first run offers the link. Until Connect says which, neither shows. */
  if (onPlace && !full && holds && !onLan() && !phonesFailed) {
    if (phones === undefined) return <div className="panel welcome" key="link-first" />;
    if (linkedToEnclavis(phones)) {
      return <Linked status={phones} account={account} still={still} updates={updates} onReread={rereadPhones} onStart={down ? onStart : undefined}
        problem={say ?? (down ? "Connect has stopped." : stage.health === "Ready" ? undefined : stage.because ?? stage.health)}
        onFull={() => { keep(() => sessionStorage, FULL); setFull(true); }} />;
    }
    if (welcome && !own) return <LinkFirst still={still} onReread={rereadPhones} onOwn={() => { keep(() => localStorage, OWN); setOwn(true); }} />;
  }
  if (welcome) {
    return <FirstRun view={setUp} stale={stage.stale} allow={allow} signedIn={account?.state === "ready"} hasModel={hasModel} needsProvider={needsProvider} still={still} fixes={fixes} onPlace={onPlace} onKey={() => onList("add-provider")}
      onFix={attend} onRefresh={onRefresh} onSetUp={() => { setHeld(true); void setUpNow(onRefresh); }} onLeave={leave} />;
  }
  return (
    <div className="panel home-page act-col" key="home">
      <div className="body-top"><h3 ref={top} tabIndex={-1}>Home</h3></div>
      {say ? <p className="banner">{ICONS.warn}<span>{say}</span></p> : null}
      {!current ? null : onPlace && accountNeeded ? (
        <p className="banner quiet">{ICONS.enclavis}<span>Review access to your Enclavis models in Account.</span>
          <span className="act-row">
            {fresh && left ? <button type="button" className="btn sm" onClick={back}>Resume setup</button> : null}
            <button type="button" className="btn sm" onClick={() => onList("account")}>Open Account</button>
          </span>
        </p>
      ) : fresh ? (
        <p className="banner quiet">{ICONS.enclavis}<span>{resume}</span>
          <span className="act-row"><button type="button" className="btn sm" onClick={back}>{setUp.phase === "running" ? "View progress" : "Resume setup"}</button></span>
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
              {!current ? null : (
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
        <section aria-labelledby="first-prompt">
          <h2 id="first-prompt">Send your first prompt<span className="grow" /><button type="button" className="quiet" onClick={hidePrompt}>Dismiss</button></h2>
          <p className="banner quiet"><span>Start a new {first.name} session and send:<br /><strong>{SAMPLE}</strong></span>
            <span className="act-row">
              <CopyName name={SAMPLE} label="Copy prompt" className="btn sm" />
              {ready && onSession && first.agentControl?.workbenchEligible ? <button type="button" className="btn main sm" onClick={() => onSession(first)}>Open {first.name}</button> : null}
            </span>
          </p>
        </section>
      ) : null}
      {wants.length ? (
        <section className="act-col">
          <h2>Needs you</h2>
          <Attention list={wants} all={fixes.length > 0} onGo={attend} onAll={() => onList("attention")} still={still} />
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
      {!down && ready && (!fresh || left) ? (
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
      {down ? null : <EnclavisEntry />}
      {down ? null : <PhoneEntry />}
      {recent ? <Recent read={recent} onAll={() => onList("activity")} /> : null}
    </div>
  );
}
