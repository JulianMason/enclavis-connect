import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { FIRST, stageOf } from "../data/stages";
import type { Health, Stage } from "../data/types";
import { keychainSaid } from "../product-control/keychain";
import { refused } from "../product-control/plain";
import { settledRepairs } from "../product-control/repair-said";
import { useProductChanges } from "../product-control/useProductChanges";
import { Ceremony, ControlTransportFailure, createControlTransport, mayHaveRun, onAnsweredAgain, projectControlStatus, type ProductIntent, type ProductControlProjection } from "../product-control";
import type { ControlStatusV1, EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import type { UsageQueryV1, UsageReportV1 } from "../../../../packages/connect/src/contracts/usage-types";
import type { PackageSourceSearchResultV1 } from "../../../../packages/connect/src/packages/index";
import type { ToolCallLogQueryV1, ToolCallLogV1 } from "../../../../packages/connect/src/contracts/tool-call-types";
import type { BuiltToolDataChangedV1, BuiltToolDataV1, BuiltToolFilesV1, BuiltToolRunV1, BuiltToolScreenV1, BuiltToolsReadV1, EventHookChangedV1, EventHooksReadV1, ScheduleChangedV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { BuiltToolControl } from "./BuiltTools";
import type { TrustControl } from "./Trust";
import type { TrustReadV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { useBox } from "./box";
import { Connect } from "./Connect";
import type { ModelSwitch } from "./ModelList";
import type { AccountNote } from "./Account";
import type { PackageCatalogueItem } from "./PackageList";
import { LAYOUTS, SHADOW } from "./geometry";
import { useInertGoo } from "./goo";
import { Scenarios } from "./Scenarios";
import { Unavailable, type ServiceFailure } from "./Unavailable";
import { useResolvedTheme } from "./theme";
import { Toaster } from "./Sonner";
import { holdOf, withoutHeld } from "../product-control/hold";
import { askBrowser, useBrowser, withBrowser } from "../product-control/browser";
import { HoldProvider, useHoldControl } from "../product-control/Holds";

/* Only the deployment's own sign in page, as the daemon names it: exact origin, path and query keys. */
const enclavisSignInUrl = (challenge: { authorizationUrl?: unknown; expiresAt?: unknown }, signInOrigin: string | undefined): string | undefined => {
  if (typeof challenge.authorizationUrl !== "string" || typeof challenge.expiresAt !== "string" || signInOrigin === undefined || !(Date.parse(challenge.expiresAt) > Date.now())) return undefined;
  try {
    const url = new URL(challenge.authorizationUrl);
    if (url.origin !== signInOrigin || url.pathname !== "/connect/authorize" || [...url.searchParams.keys()].sort().join("&") !== "authorization_id&state" || !url.searchParams.get("authorization_id") || !url.searchParams.get("state") || url.username || url.password || url.hash) return undefined;
    return url.toString();
  } catch { return undefined; }
};
type ModelPage = { readonly items: ControlStatusV1["product"]["catalogue"]["models"]; readonly nextCursor?: string | null; readonly authorityRevision: number; readonly status: string };
/* The status carries only the first page of models. The rest are read page by
   page, so a provider with 300 models shows all 300. If the catalogue moves
   while it is read, the first page stands until the next refresh. */
const withEveryModel = async (transport: ReturnType<typeof createControlTransport>, next: ControlStatusV1): Promise<ControlStatusV1> => {
  const catalogue = next.product.catalogue;
  if (catalogue.status !== "ready" || catalogue.models.length >= catalogue.modelCount) return next;
  const models: ControlStatusV1["product"]["catalogue"]["models"][number][] = [];
  let cursor: string | undefined;
  try {
    // ponytail: 40 pages of 50 is 2000 models; read more on demand if a Mac ever holds that many.
    for (let read = 0; read < 40; read += 1) {
      const page = await transport.action<ModelPage>({ schema: "connect.control.v1", actionId: "catalogue.search", operation: "query", input: { resourceKind: "model", ...(cursor ? { cursor } : {}) } });
      if (page.status !== "ready" || page.authorityRevision !== catalogue.authorityRevision) return next;
      models.push(...page.items);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
  } catch { return next; }
  return { ...next, product: { ...next.product, catalogue: { ...catalogue, models } } };
};
const SCENARIOS = new URLSearchParams(window.location.search).get("scenarios") === "1";
const LOADING_STAGE: Stage = {
  key: "loading",
  title: "Loading Connect",
  health: "Starting",
  wait: 0,
  attend: [],
  signed: "out",
  limited: true,
  still: true,
};

/* The web app itself: one canvas, opening into a liquid spine. The mockup wore
   a drawn macOS window so a browser could stand in for the desktop build. Here
   the browser is the product, so the canvas sits in the page directly and takes
   the whole window. */
export function App() {
  const theme = useResolvedTheme();
  useInertGoo();
  /* The window, measured once here and read everywhere. */
  const box = useBox();
  /* The goo is poured in a real colour, so the shadow has to follow the theme
     rather than the preference: "auto" is not a colour. */
  const shadow = SHADOW[theme === "dark" ? "dark" : "light"];
  const [ready, setReady] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /* The named mock states are only available when a reviewer explicitly asks
     for them. Production always starts with the daemon projection. */
  const [key, setKey] = useState("");
  const [projection, setProjection] = useState<ProductControlProjection | null>(null);
  const [status, setStatus] = useState<ControlStatusV1 | null>(null);
  const [failure, setFailure] = useState<ServiceFailure | null>(null);
  const [accountNote, setAccountNote] = useState<AccountNote | null>(null);
  const [productIntent, setProductIntent] = useState<ProductIntent | null>(null);
  const [seek, setSeek] = useState(0);
  const [packageSources, setPackageSources] = useState<readonly PackageCatalogueItem[]>([]);
  const [packageSourceFailure, setPackageSourceFailure] = useState<string | null>(null);
  const transport = useMemo(() => createControlTransport(), []);
  const refreshPackageSources = useCallback(async () => {
    const pages = await Promise.allSettled((["executor", "integrations"] as const).map((source) => transport.action<PackageSourceSearchResultV1>({ schema: "connect.control.v1", actionId: "packages.sources", operation: "query", input: { source, query: "", limit: 20, offset: 0 } })));
    const available = pages.flatMap((page) => page.status === "fulfilled" ? page.value.results : []);
    setPackageSources(available);
    setPackageSourceFailure(available.length === 0 && pages.every((page) => page.status === "rejected") ? "Connect could not load the package list, so you cannot add new packages now. Packages you have keep working. Reopen Connect to try again." : null);
  }, [transport]);
  /* When the service first said it was catching up, so the window can tell the
     owner once that has gone on too long to be true. */
  const staleSince = useRef<number | null>(null);
  /* The catalogue loads apart from the window, so a connection takes the mark
     and name of the row it was picked by once the catalogue is here. */
  const rowAt = useRef<typeof import("../data/registry")["rowAt"] | undefined>(undefined);
  const catalogueAsked = useRef(false);
  const refresh = useCallback(async () => {
    try {
      const next = await withEveryModel(transport, await transport.status());
      const daemon = next.product.daemon;
      staleSince.current = daemon.status === "degraded" && daemon.reason === "stale_projection" ? staleSince.current ?? Date.now() : null;
      setStatus(next);
      settledRepairs(next.product.agentAccess.agents);
      setProjection(projectControlStatus(withoutHeld(next), staleSince.current === null ? 0 : Date.now() - staleSince.current, rowAt.current));
      setFailure(null);
    } catch (error) {
      setProjection(null);
      // A new value on each failed read, so the unavailable screen reads the cause again on the same beat.
      setFailure(error instanceof ControlTransportFailure ? { code: error.code, message: error.message } : { code: "unknown", message: refused("unknown") });
    }
  }, [transport]);
  /* The Skills and Packages pages read again when Connect says a Skill copy changed, not on the beat below. */
  const [watched, setWatching] = useState<"skills" | "packages" | null>(null);
  const watching = watched !== null;
  const waiting = useProductChanges(transport, refresh, watching && !SCENARIOS) && watching;
  /* Opening the Skills page asks Connect once to look at every copy on disk. A copy that changed advances product.changes, so the waiter above reads it; a look that fails leaves the last records showing. */
  const skillsOpen = watched === "skills";
  useEffect(() => {
    if (skillsOpen && !SCENARIOS) transport.action({ schema: "connect.control.v1", actionId: "packages.inspect_copies", operation: "query", input: {} }).catch(() => undefined);
  }, [skillsOpen, transport]);
  const accountAction = useCallback(async (actionId: "enclavis.sign_in" | "enclavis.cancel_sign_in" | "enclavis.sign_out") => {
    setAccountNote(null);
    try {
      const result = await transport.action({ schema: "connect.control.v1", actionId, operation: "commit", input: {} }) as { authorizationUrl?: unknown; expiresAt?: unknown; state?: unknown };
      if (actionId === "enclavis.sign_in") {
        const url = enclavisSignInUrl(result, status?.product.enclavisAccount.signInOrigin);
        if (url === undefined) setAccountNote({ text: "Enclavis sent a sign in page Connect cannot open, so nothing was opened. Try again in a moment.", warn: true });
        else await transport.openAuthorization(url);
      }
      // The daemon answers a cancel with the account it went back to, so the note says which one that is.
      if (actionId === "enclavis.cancel_sign_in") setAccountNote({ text: result.state === "ready" ? "You cancelled the new sign in. You are still signed in as before." : "You cancelled the sign in. Nothing was signed in and nothing was written.", warn: false });
    } catch (error) {
      setAccountNote({ warn: true, text: error instanceof ControlTransportFailure && error.code === "enclavis_signing_out" ? "Enclavis is still signing out. Sign in again once it finishes." : mayHaveRun(error) ? (error as Error).message : `Enclavis ${actionId === "enclavis.sign_out" ? "sign out did not finish" : actionId === "enclavis.sign_in" ? "sign in could not start" : "sign in did not cancel"}. ${error instanceof Error ? error.message : ""}`.trim() });
    } finally { await refresh(); }
  }, [refresh, status, transport]);
  /* The Account screen shows its own refusals, so this only commits and then refreshes, which
     keeps the bell and Needs attention in step with what was just decided. */
  const roomWakeAction = useCallback(async (change: Readonly<Record<string, string | boolean | null>>) => {
    try { return await transport.action<EnclavisAccountSnapshotV1>({ schema: "connect.control.v1", actionId: "enclavis.room_wake", operation: "commit", input: { ...change } }); }
    finally { void refresh(); }
  }, [refresh, transport]);
  /* A model switch applies at once, with no sheet: one commit per sign in, then
     the list is read again so every row shows what Connect now holds. */
  const modelSwitch = useCallback(async (changes: readonly ModelSwitch[]) => {
    try { for (const change of changes) await transport.action({ schema: "connect.control.v1", actionId: "models.set_enabled", operation: "commit", input: { ...change } }); }
    finally { await refresh(); }
  }, [refresh, transport]);
  /* A removal applies at once and waits in Connect for its Undo, in place of a confirm. One Connect refuses opens its sheet, which says why. */
  const holds = useHoldControl(transport, status, refresh);
  const browser = useBrowser(!SCENARIOS);
  const world = useMemo(() => withBrowser(projection?.world, browser), [projection, browser]);
  const askIntent = useCallback((intent: ProductIntent) => {
    /* Undo cannot put back what Browser takes off the browser, so its removal asks first. */
    if (intent.kind === "disconnect" && intent.connectionId === browser?.connectionId) { setProductIntent({ ...intent, browser: true }); return; }
    const request = holdOf(intent, status);
    if (request === undefined) setProductIntent(intent);
    else void holds.remove(request).then((refusal) => { if (refusal !== undefined) setProductIntent(intent); });
  }, [browser?.connectionId, holds, status]);
  const usageQuery = useCallback(async (query: UsageQueryV1) => transport.action<UsageReportV1>({ schema: "connect.control.v1", actionId: "invocations.usage", operation: "query", input: { ...query } }), [transport]);
  const toolCalls = useCallback(async (query: ToolCallLogQueryV1) => transport.action<ToolCallLogV1>({ schema: "connect.control.v1", actionId: "invocations.tool_calls", operation: "query", input: { ...query } }), [transport]);
  const builtTools = useMemo<BuiltToolControl>(() => ({
    read: async (start, show) => transport.action<BuiltToolsReadV1>({ schema: "connect.control.v1", actionId: "built_tools.read", operation: "query", input: { ...(start ? { start } : {}), ...(show === undefined ? {} : { show }) } }),
    files: async (name, version, texts, against) => transport.action<BuiltToolFilesV1>({ schema: "connect.control.v1", actionId: "built_tools.files", operation: "query", input: { name, version, ...(texts === undefined ? {} : { texts }), ...(against === undefined ? {} : { against }) } }),
    add: async (from) => { const added = await transport.action<{ name: string; version: number }>({ schema: "connect.control.v1", actionId: "built_tools.add", operation: "commit", input: { ...from } }); await refresh(); return added; },
    rename: async (name, to) => { await transport.action({ schema: "connect.control.v1", actionId: "built_tools.rename", operation: "commit", input: { name, to } }); await refresh(); },
    decide: async (name, version, decision) => { await transport.action({ schema: "connect.control.v1", actionId: "built_tools.decide", operation: "commit", input: { name, version, decision } }); await refresh(); },
    schedule: async (change) => { const changed = await transport.action<ScheduleChangedV1>({ schema: "connect.control.v1", actionId: "schedules.change", operation: "commit", input: { ...change } }); await refresh(); return changed; },
    trial: async (name, version, input) => { await transport.action({ schema: "connect.control.v1", actionId: "built_tools.trial", operation: "commit", input: { name, version, input } }); await refresh(); },
    run: async (name, input) => { const ran = await transport.action<BuiltToolRunV1>({ schema: "connect.control.v1", actionId: "built_tools.run", operation: "commit", input: { name, input } }); await refresh(); return ran; },
    restore: async (name, version) => { await transport.action({ schema: "connect.control.v1", actionId: "built_tools.restore", operation: "commit", input: { name, version } }); await refresh(); },
    skill: async (name, version, skill, text) => { await transport.action({ schema: "connect.control.v1", actionId: "built_tools.skill", operation: "commit", input: { name, version, skill, ...(text === undefined ? {} : { text }) } }); await refresh(); },
    data: async (name, table) => transport.action<BuiltToolDataV1>({ schema: "connect.control.v1", actionId: "built_tools.data", operation: "query", input: { name, ...(table === undefined ? {} : { table }) } }),
    dataChange: async (name, change) => transport.action<BuiltToolDataChangedV1>({ schema: "connect.control.v1", actionId: "built_tools.data_change", operation: "commit", input: { name, change } }),
    screen: async (name) => transport.action<BuiltToolScreenV1>({ schema: "connect.control.v1", actionId: "built_tools.screen", operation: "commit", input: { name } }),
    events: async () => transport.action<EventHooksReadV1>({ schema: "connect.control.v1", actionId: "events.read", operation: "query", input: {} }),
    changeEvents: async (change) => transport.action<EventHookChangedV1>({ schema: "connect.control.v1", actionId: "events.change", operation: "commit", input: { ...change } }),
    trust: async (change) => { await transport.action({ schema: "connect.control.v1", actionId: "trust.change", operation: "commit", input: { ...change } }); },
  }), [refresh, transport]);
  const trust = useMemo<TrustControl>(() => ({
    read: async () => transport.action<TrustReadV1>({ schema: "connect.control.v1", actionId: "trust.read", operation: "query", input: {} }),
    change: async (change) => { await transport.action({ schema: "connect.control.v1", actionId: "trust.change", operation: "commit", input: { ...change } }); },
    readOnly: async (agentId, connectionIds) => { for (const connectionId of connectionIds) await transport.action({ schema: "connect.control.v1", actionId: "connections.tool_scope", operation: "commit", input: { agentId, connectionId, scope: "read", names: [] } }); },
  }), [transport]);
  const exportDiagnostics = useCallback(() => {
    if (status === null) return;
    const daemon = status.product.daemon;
    const diagnostics = daemon.diagnostics;
    const exportValue = {
      schema: "ConnectDiagnosticsExportV1",
      exportedAt: new Date().toISOString(),
      daemon: {
        status: daemon.status,
        mode: daemon.mode,
        socketTransport: daemon.socketTransport,
        ...(daemon.status === "degraded" ? { reason: daemon.reason } : {}),
        diagnostics: {
          startedAt: diagnostics.startedAt,
          processId: diagnostics.processId,
          version: diagnostics.version,
          runtimeIdentity: diagnostics.runtimeIdentity.status === "verified" ? { status: "verified", commit: diagnostics.runtimeIdentity.identity.commit } : { status: diagnostics.runtimeIdentity.status },
          database: { status: diagnostics.database.status, schemaVersion: diagnostics.database.schemaVersion },
          credentialStore: diagnostics.credentialStore,
          inventory: diagnostics.inventory,
          lastMeaningfulError: diagnostics.lastMeaningfulError,
          supportId: diagnostics.supportId,
          applicationUpdate: diagnostics.applicationUpdate,
          lifecycle: diagnostics.lifecycle,
          diagnosticsExport: diagnostics.diagnosticsExport,
        },
      },
      workbench: {
        status: status.product.workbench.status,
        ...(status.product.workbench.status === "ready" || status.product.workbench.status === "unavailable" ? { observedVersion: status.product.workbench.observedVersion, targetVersion: status.product.workbench.targetVersion, updateAvailable: status.product.workbench.updateAvailable } : {}),
        provenance: status.product.workbench.provenance,
      },
      account: { state: status.product.enclavisAccount.state, sessionGeneration: status.product.enclavisAccount.sessionGeneration },
    };
    const blob = new Blob([JSON.stringify(exportValue, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "enclavis-connect-diagnostics.json";
    anchor.click();
    URL.revokeObjectURL(url);
  }, [status]);
  useEffect(() => { if (!SCENARIOS) { void refresh(); void refreshPackageSources(); } }, [refresh, refreshPackageSources]);
  /* A change that got no answer may have run, so the window reads everything again as soon as Connect answers. */
  useEffect(() => SCENARIOS ? undefined : onAnsweredAgain(refresh), [refresh]);
  useEffect(() => {
    const connected = (status?.product.connections.toolSources.length ?? 0) + (status?.product.enclavisConnections.toolSources.length ?? 0);
    if (connected === 0 || catalogueAsked.current) return;
    catalogueAsked.current = true;
    /* A catalogue that did not load is asked for again on the next status. */
    void import("../data/registry").then((registry) => { rowAt.current = registry.rowAt; void refresh(); }, () => { catalogueAsked.current = false; });
  }, [status, refresh]);
  /* Approvals, finished calls and health change while the window is open, so
     it asks again on a steady beat while it can be seen, faster while a sign in
     is waiting on the browser. */
  const authorizing = status?.product.enclavisAccount.state === "authorizing" || (status?.product.connections.pendingAuthorizations?.length ?? 0) > 0;
  /* A window the system calls hidden still asks, only less often. The desktop
     web view can report a window hidden after it was covered and never say it
     came back, and then Home kept the counts it had before an attach finished
     in the terminal or the browser. The desktop shell also says when its
     window is looked at again. */
  useEffect(() => {
    if (SCENARIOS) return;
    const look = () => { if (document.visibilityState === "visible") void refresh(); };
    const shown = () => void refresh();
    // A beat that lands while the last read still waits on a slow Enclavis is skipped, so reads never pile up.
    let beat = 0; let reading = false;
    const poll = waiting ? undefined : window.setInterval(() => { beat += 1; if (!reading && (document.visibilityState === "visible" || beat % 4 === 0)) { reading = true; void refresh().finally(() => { reading = false; }); } }, authorizing ? 3_000 : 5_000);
    window.addEventListener("focus", look);
    window.addEventListener("connect-shown", shown);
    // The Mac app says when a notice came or went, so the bell drops in the same pass that takes the notice away.
    window.addEventListener("connect-notices", shown);
    document.addEventListener("visibilitychange", look);
    return () => { if (poll !== undefined) window.clearInterval(poll); window.removeEventListener("focus", look); window.removeEventListener("connect-shown", shown); window.removeEventListener("connect-notices", shown); document.removeEventListener("visibilitychange", look); };
  }, [refresh, authorizing, waiting]);
  /* A plan sign in that the browser finished, with no sheet left to finish it,
     opens one that does. Once per sign in, so a refusal is not shown again and
     again; Needs attention still holds it. */
  const offered = useRef(new Set<string>());
  useEffect(() => {
    if (SCENARIOS || productIntent !== null) return;
    const ready = status?.product.connections.pendingAuthorizations?.find((item) => item.state === "authorized" && !offered.current.has(item.planId));
    if (ready === undefined) return;
    offered.current.add(ready.planId);
    setProductIntent({ kind: "finish_sign_in", planId: ready.planId, planDigest: ready.planDigest, connectionId: ready.connectionId, label: ready.label });
  }, [status, productIntent]);
  const written = SCENARIOS ? stageOf(key || FIRST.key) : projection?.stage ?? LOADING_STAGE;
  /* One arrangement, kept in a list because the list is what the seats and
     the folds are written against. */
  const layout = LAYOUTS[0]!;

  /* Starting and stopping have to land somewhere, or the lifecycle flow says
     "Connect is ready" over a header that still reads Stopped. The written
     scenario is where the window starts; from then on this is the truth, until
     another scenario is chosen. */
  const [live, setLive] = useState<Health | null>(null);
  /* Where the boot below is meant to end up, when it was asked for rather than
     simply the window opening. Written by Start Connect, read once and wiped. */
  const landing = useRef<Health | null>(null);
  useEffect(() => { setLive(null); landing.current = null; }, [key]);
  const stage = useMemo(
    () => (live === null || live === written.health
      ? written
      : { ...written, health: live, stale: live === "Stopped" ? true : undefined }),
    [written, live],
  );

  /* Reduced motion is a fact about the person, not about the scenario. The
     scenario can ask for it, and the machine can insist on it, and either is
     enough. */
  const [prefersStill, setPrefersStill] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setPrefersStill(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  const still = prefersStill || !!stage.still;

  /* The mark builds itself first. The rest of the product flies out of it once
     the enclave is drawn.

     Nothing is said about it under a second: a message that appears and goes
     before it can be read is noise. Past that, the wait gets a word, and past
     five seconds it gets a reason. */
  const held = still ? 0 : Math.max(stage.wait, 1150);
  const [waited, setWaited] = useState(0);

  /* Starting Connect is this window coming up, played again in place. The app
     already owns that animation: the product falls back into the mark, the
     mark builds itself out of the liquid, and the pieces fly out of it. A
     separate page with a progress line beside it would be a second answer to
     a question the window answers with its own body.

     `boot` counts the presses, so the effect below runs again on each one;
     `landing` is what the replay is for, and only a replay that was asked for
     lands on Ready. */
  const [boot, setBoot] = useState(0);
  const startConnect = () => {
    landing.current = "Ready";
    setBoot((n) => n + 1);
  };

  useEffect(() => {
    const land = () => {
      setReady(true);
      if (landing.current) { setLive(landing.current); landing.current = null; }
    };
    setReady(false);
    setWaited(0);
    if (timer.current) clearTimeout(timer.current);
    if (held === 0) { land(); return; }
    timer.current = setTimeout(land, held);
    const tick = setInterval(() => setWaited((w) => w + 250), 250);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      clearInterval(tick);
    };
  }, [held, stage.key, boot]);

  const starting = !ready && waited >= 1000;
  const slow = !ready && waited >= 5000 && !!stage.because;

  /* Stopped is not "starting": the health word is the truth about the machine,
     and while the mark is still building the only truth is that it is. */
  const health = ready ? stage.health : "Starting";

  if (!SCENARIOS && !projection) {
    return (
      <div className="shell">
        <div className="bar"><span className="brand">Enclavis Connect</span></div>
        <main className="stage">
          {failure ? <Unavailable failure={failure} transport={transport} onRetry={refresh} /> : <p className="lifting alone"><span>Loading Connect…</span></p>}
        </main>
      </div>
    );
  }

  return (
    <HoldProvider value={holds}>
    <div className="shell">
      <div className="bar">
        <span className="brand">Enclavis Connect</span>
        {/* Where Connect stands, in one word a person would use, and only when
            that word is not "Ready". A working app saying it is working is the
            interface reading its own screen out loud: the circles are already
            there, and they are only there because it is running. */}
        {health === "Ready" ? null : health === "Needs attention" ? (
          <button type="button" className="well needs-attention" onClick={() => setSeek((n) => n + 1)}>
            <i></i>
            <span>{health}</span>
          </button>
        ) : (
          <span className={`well ${health.toLowerCase().replace(/ /g, "-")}`}>
            <i></i>
            <span>{health}</span>
          </span>
        )}
        {stage.offline ? <span className="well offline" title={stage.because ?? undefined}><i></i><span>Offline</span></span> : null}
        <span className="grow"></span>
      </div>

      <div className={`stage${still ? " still" : ""}`} style={{ position: "relative" }}>
        <Connect shadow={shadow} run={boot} ready={ready} stage={stage} layout={layout} box={box} still={still} onHealth={setLive} onStart={SCENARIOS ? startConnect : () => setProductIntent({ kind: "lifecycle", action: "start" })} projectionWorld={SCENARIOS ? undefined : world} readOnly={!SCENARIOS} accountWho={SCENARIOS ? undefined : null} accountSnapshot={SCENARIOS ? undefined : projection?.account} accountNote={accountNote} usageSnapshot={SCENARIOS ? undefined : status?.product.usage} onUsageQuery={SCENARIOS ? undefined : usageQuery} onUsageExport={SCENARIOS ? undefined : transport.exportUsage} onToolCalls={SCENARIOS ? undefined : toolCalls} builtTools={SCENARIOS ? undefined : builtTools} trust={SCENARIOS ? undefined : trust} packageSources={SCENARIOS ? undefined : packageSources} packageSourceFailure={SCENARIOS ? undefined : packageSourceFailure} onSignInAction={SCENARIOS ? undefined : () => void accountAction("enclavis.sign_in")} onCancelAction={SCENARIOS ? undefined : () => void accountAction("enclavis.cancel_sign_in")} onSignOutAction={SCENARIOS ? undefined : () => void accountAction("enclavis.sign_out")} onRoomWakeAction={SCENARIOS ? undefined : roomWakeAction} onModelSwitch={SCENARIOS ? undefined : modelSwitch} onRefresh={SCENARIOS ? undefined : refresh} onProductIntent={SCENARIOS ? undefined : askIntent} productionSelf={SCENARIOS ? undefined : projection?.self} onDiagnosticsExport={SCENARIOS ? undefined : exportDiagnostics} desktop={transport.kind === "tauri"} seek={seek} onWatch={SCENARIOS ? undefined : setWatching} />
        {!SCENARIOS && productIntent ? <Ceremony intent={productIntent} transport={transport} connections={status?.product.connections} account={status != null && status.product.enclavisAccount.state !== "signed_out"} heldCalls={status?.heldCalls?.map((call) => call.invocationId)} keychain={keychainSaid(status?.product.daemon.diagnostics.credentialStore)} refresh={productIntent.kind === "disconnect" && productIntent.browser ? async () => { await askBrowser("browser.status"); await refresh(); } : refresh} onClose={() => setProductIntent(null)} onLifecycle={setLive} onSwitch={setProductIntent} /> : null}
        {starting ? (
          <p className="lifting">
            <span>Starting Connect…</span>
            {slow ? <span className="lifting-why">{stage.because}</span> : null}
          </p>
        ) : null}
        {stage.progress !== undefined && ready ? (
          <p className="lifting under">
            <span>{stage.because}</span>
            <span className="lifting-bar"><i style={{ width: `${Math.round(stage.progress * 100)}%` }}></i></span>
          </p>
        ) : null}
      </div>

      {SCENARIOS ? <Scenarios stage={key || FIRST.key} setStage={setKey} /> : null}
      <Toaster />
    </div>
    </HoldProvider>
  );
}
