import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";

import type { ConnectionSnapshotV1, RepairFixV1, ToolProtocolV1 } from "../../../../packages/connect/src/contracts/types";
import { OAUTH_SUBSCRIPTIONS } from "../../../../packages/connect/src/contracts/oauth-subscriptions";

import { atOwnDomain, hostOfAddress } from "../data/catalogue-address";
import { Checkbox } from "../ui/Checkbox";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/Menu";
import { CopyName, WarnNote } from "../ui/Note";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/Select";
import { Sheet } from "../ui/Sheet";
import { openScope, scopeKey, ToolScopeRows, type ScopeDraft } from "../ui/ToolScope";
import { useHolds } from "./Holds";
import { useOnce } from "../ui/use-once";
import { showTerminal } from "../ui/workspaces-live";
import { AgentImport } from "./AgentImport";
import { ClaudeSignIn } from "./ClaudeSignIn";
import { HarnessQuestion } from "./HarnessQuestion";
import { ApprovalCard } from "./ApprovalCard";
import type { KeychainSaid } from "./keychain";
import { ProductUpdate } from "./ProductUpdate";
import { UninstallHeld } from "./UninstallHeld";
import { SignInWait, type SignInWaiting } from "./SignInWait";
import { Box, ClientCredentialsFields, clientCredential, clientDraftOf, type ClientDraft } from "./ClientCredentials";
import { OwnClientStep, ownClientChange, ownClientCredential, ownClientOf, type OwnClient } from "./OwnClientStep";
import { EMPTY_SERVICE_ACCOUNT, ServiceAccountFields, serviceAccountInput } from "./ServiceAccount";
import { Workspaces } from "./Workspaces";
import { plain, planRefusal } from "./plain";
import { mayHaveRun } from "./transport";
import type { ControlTransport, ProductControlEnvelope } from "./types";
import type { AccessTarget, Limit } from "../data/types";
import { skillsGot, skillsLost, skillsToGet, skillsToLose } from "./attach-skills";
import { awaitAnswer, unanswered } from "./lost-approval";
import { openTrust } from "../ui/Trust";
import { heardRepair } from "./repair-said";
import { RepairProgress, useRepairProgress, type RepairEnd } from "./RepairProgress";
import { restartWords } from "./running-harness";
import { heldBack, losingReaders, partlyReleased, seesAfter, seesBefore, targetsSay } from "./skill-readers";
import { accessCommand, BUSY, disposition, ENDED, envelope, errorText, LOST, packageSourceInput, plannedOf, previewTarget, raisedAccess, record, REPLAN, sameCommand, targetKey } from "./change";
import { actLabel, afterRelease, AGENT_TESTING, AGENT_WORKING, agentStep, authorityOf, inPlaceId, intentTitle, kindOf, PACKAGE_SAY, readersChange, subjectOf, takesOut, waitingOf, workingLabel, type AuthorityId, type Decision, type Pending, type Planned, type ProductIntent } from "./intent";
import { KEYCHAIN, THIS_MAC, THIS_MAC_UP, YOUR_MAC } from "../data/platform";

export type { ProductIntent, WorkspaceHarness } from "./intent";

/* The model apps that run on this Mac, by the name they open by. */
const LOCAL_APPS = ["Ollama", "LM Studio"] as const;

/** A focused owner-plan sheet. It never chooses a mutation on the user's behalf. */
export function Ceremony({ intent, transport, connections, account, heldCalls, keychain, refresh, onClose, onSwitch }: { intent: ProductIntent; transport: ControlTransport; connections?: ConnectionSnapshotV1 | undefined; /** Whether the owner has an Enclavis account to keep things on. */ account?: boolean; /** Calls waiting out their hold before sending. */ heldCalls?: readonly string[] | undefined; keychain?: KeychainSaid | undefined; refresh: () => Promise<void>; onClose: () => void; onSwitch?: (intent: ProductIntent) => void }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [raised, setRaised] = useState<string[] | null>(null);
  const [going, setGoing] = useState(false);
  const [waiting, setWaiting] = useState<SignInWaiting | null>(() => waitingOf(intent));
  const [message, setMessage] = useState<string | null>(null);
  /* A failure with a known fix keeps its reason, so its note carries the button that does the fix. */
  const [trouble, setTrouble] = useState<{ readonly reason: string; readonly url?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /* An allowed call that holds before sending is in its Undo toast now, so its card has nothing left to wait for. */
  useEffect(() => { if (intent.kind === "resume_approval" && heldCalls?.includes(intent.invocationId)) onClose(); }, [heldCalls, intent, onClose]);
  /* A package change that failed leaves its plan behind: the package settled somewhere new, so the page offers the next step, not this sheet. */
  const [spent, setSpent] = useState(false);
  /* A plan that ran out or went stale is made again, so the one button says that. It keeps the reason, since a detach Connect left as it was is named for the detach. */
  const [replan, setReplan] = useState<string | false>(false);
  /* A package left part way asks which way to settle it; the daemon refuses a recovery that does not say. */
  const [recovery, setRecovery] = useState<"complete_original_generation" | "rollback_original_generation">("complete_original_generation");
  const recovering = intent.kind === "package_action" && intent.command === "recover";
  const { working, once, running } = useOnce();
  const [authorityId, setAuthorityId] = useState<AuthorityId>(authorityOf(intent));
  const [provider, setProvider] = useState(intent.kind === "add_model" ? intent.provider ?? "" : "");
  const [endpoint, setEndpoint] = useState(intent.kind === "add_model" ? intent.endpoint ?? "" : "");
  const [label, setLabel] = useState("label" in intent ? intent.label ?? "" : "");
  const [protocol, setProtocol] = useState<ToolProtocolV1>(intent.kind === "add_tool_source" && intent.protocol ? intent.protocol : "mcp");
  const [source, setSource] = useState(intent.kind === "add_tool_source" ? intent.source ?? "" : intent.kind === "edit_connection" ? intent.address : "");
  const [secret, setSecret] = useState("");
  const wayOf = (next: ProductIntent): "plan" | "key" | "client" | "account" => next.kind === "add_model" && next.signIn ? "plan" : next.kind === "edit_connection" && next.clientCredentials ? "client" : "key";
  const [way, setWay] = useState(wayOf(intent));
  const savedClient = useMemo(() => intent.kind === "edit_connection" && intent.client ? clientDraftOf(intent.client) : undefined, [intent]);
  const [client, setClient] = useState<ClientDraft>(() => clientDraftOf(intent.kind === "edit_connection" ? intent.client : undefined));
  const [keyFile, setKeyFile] = useState(EMPTY_SERVICE_ACCOUNT);
  const [own, setOwn] = useState<OwnClient | null>(null);
  const savedApp = intent.kind === "reauthorize" ? connections?.toolSources.find((row) => row.connectionId === intent.connectionId)?.detail?.ownClient?.clientId : undefined;
  useEffect(() => setOwn(savedApp ? { clientId: savedApp, clientSecret: "" } : null), [intent, savedApp]);
  const [more, setMore] = useState(false);
  const [agentId, setAgentId] = useState(intent.kind === "workbench_open" ? intent.agentId ?? "" : "");
  const [accessSelected, setAccessSelected] = useState<Record<string, boolean>>({});
  const [accessLimits, setAccessLimits] = useState<Record<string, Limit>>({});
  const [accessLimitChoice, setAccessLimitChoice] = useState<Limit | "mixed">("ask");
  /* Tool scopes picked in this sheet apply with Save, like the rest of it; Cancel lets them go. */
  const [scopeDraft, setScopeDraft] = useState<ScopeDraft>({});
  const holds = useHolds();
  const [continuation, setContinuation] = useState<Record<string, unknown> | null>(null);
  const [planned, setPlanned] = useState<Planned | null>(null);
  /* The harness opened, but macOS kept its Terminal from coming forward. */
  const [inTerminal, setInTerminal] = useState(false);
  /* What a Skill change wrote, took out or let go of; the sheet stays to say it. */
  const [done, setDone] = useState<{ readonly say: string; readonly lines: readonly string[]; readonly next?: { readonly label: string; readonly intent: ProductIntent }; readonly partial?: true } | null>(null);
  const confirmed = useRef<Planned | null>(null);
  const shown = useRef<Pending | null>(null);
  const asks = useRef(0);
  /* A pane change confirmed while another ran stays open, so Try again sends it again while it is fresh. */
  const waited = useRef<Pending | null>(null);
  /* An attach pressed on a row runs in place: no sheet unless Connect asks something, takes Skills away, or fails. */
  const [quiet, setQuiet] = useState(false);
  const tried = useRef(false);
  /* The kind follows the address until the person picks one. */
  const kindSet = useRef(false);
  /* A Repair shows its steps as Connect reports them, and stays to say how it ended. */
  const stepped = intent.kind === "agent_action" && intent.command === "repair" && !intent.newPass;
  const [repairPlan, setRepairPlan] = useState<string | null>(null);
  const [repairEnd, setRepairEnd] = useState<RepairEnd | undefined>(undefined);
  const repairSeen = useRepairProgress(transport, repairPlan, repairEnd !== undefined);
  const seenRef = useRef(repairSeen);
  seenRef.current = repairSeen;
  const repairShown = repairPlan !== null && repairSeen !== undefined;

  useEffect(() => {
    setQuiet((intent.kind === "agent_action" || intent.kind === "add_tool_source") && intent.inPlace === true && !intent.unavailableReason); tried.current = false;
    setPending(null); setRaised(null); setWaiting(waitingOf(intent)); setMessage(null); setTrouble(null); setContinuation(null); setBusy(false); setAuthorityId(authorityOf(intent)); setInTerminal(false); setDone(null); setReplan(false); setSpent(false); setRecovery("complete_original_generation"); setRepairPlan(null); setRepairEnd(undefined);
    setProvider(intent.kind === "add_model" ? intent.provider ?? "" : "");
    setEndpoint(intent.kind === "add_model" ? intent.endpoint ?? "" : "");
    setLabel("label" in intent ? intent.label ?? "" : "");
    setProtocol(intent.kind === "add_tool_source" ? intent.protocol ?? (intent.source ? kindOf(intent.source) : "mcp") : "mcp");
    kindSet.current = intent.kind === "add_tool_source" && intent.protocol !== undefined;
    setSource(intent.kind === "add_tool_source" ? intent.source ?? "" : intent.kind === "edit_connection" ? intent.address : "");
    setAgentId(intent.kind === "workbench_open" ? intent.agentId ?? "" : "");
    if (intent.kind === "access_change") {
      // Only the editable toolkit shares this draft. Separate policies may name the same connection.
      const editable = intent.access.targets.filter(target => target.disabledReason === undefined);
      const selected = Object.fromEntries(editable.map((target) => [targetKey(target), target.selected]));
      const unique = [...new Set(editable.map((target) => target.mixed ? "mixed" as const : target.limit))];
      setAccessSelected(selected);
      setAccessLimits({});
      setAccessLimitChoice(unique.length === 1 ? unique[0]! : "mixed");
    } else {
      setAccessSelected({}); setAccessLimits({}); setAccessLimitChoice("ask");
    }
    setScopeDraft({});
    setSecret(""); setWay(wayOf(intent)); setClient(clientDraftOf(intent.kind === "edit_connection" ? intent.client : undefined)); setKeyFile(EMPTY_SERVICE_ACCOUNT); setMore(false);
  }, [intent]);

  /* A harness change lists the lines it writes before it is confirmed, so its
     plan is made as the sheet opens. A plan nobody confirmed, or one a newer
     plan replaced, is turned down, and asked once more if the first ask fails. */
  const turnDown = async (plan: Pending): Promise<boolean> => {
    const deny = () => transport.action(envelope(plan.actionId, "commit", { planId: plan.planId, planDigest: plan.planDigest, decision: "deny" })).then((result) => record(result)?.status === "rejected" || ENDED.includes(String(record(result)?.reason)), () => false);
    return await deny() || await deny();
  };
  /* A change that writes into the owner's own files shows its lines before they choose it. */
  const subject = subjectOf(intent);
  const lostApproval = () => subject === undefined ? undefined : unanswered(subject);
  const previewed = intent.kind === "agent_action" || (intent.kind === "workbench_update" && intent.operation === "repair") || (intent.kind === "package_action" && intent.command === "uninstall") || readersChange(intent);
  /* A plan Connect refused to make has nothing to approve, so the button makes it again. */
  const refused = ((previewed || intent.kind === "workbench_update") && planned === null && message !== null) || lostApproval() !== undefined || waited.current !== null;
  /* A removal an edited copy holds back cannot go ahead, so its sheet offers only the ways out. */
  const held = intent.kind === "package_action" && intent.command === "uninstall" && planned !== null && onSwitch !== undefined && heldBack(intent, planned.plan).length > 0;
  /* Only the newest ask of an open sheet shows its answer. An older plan that
     answers last is turned down, and a plan a newer ask replaced is never shown:
     the sheet asks once more, so it shows the plan that took its place. */
  const show = async (stillOpen: () => boolean = () => true, again = true): Promise<void> => {
    const ask = ++asks.current;
    const newest = () => stillOpen() && ask === asks.current;
    const plan = await prepare(newest);
    if (plan === "expired") {
      if (!newest()) return;
      if (again) { await show(stillOpen, false); return; }
      setMessage(plain("plan_expired")); setReplan("plan_expired");
      return;
    }
    if (plan === undefined) return;
    if (!newest()) { void turnDown(plan); return; }
    const replaced = shown.current;
    shown.current = plan;
    if (replaced !== null && replaced.planId !== plan.planId) void turnDown(replaced);
    setPlanned(plannedOf(plan));
  };
  useEffect(() => {
    setPlanned(null);
    if (!("unavailableReason" in intent && intent.unavailableReason) && lostApproval() !== undefined) { setMessage(LOST); return; }
    if (!previewed || intent.unavailableReason) return;
    let open = true;
    void show(() => open);
    return () => {
      open = false;
      if (shown.current) void turnDown(shown.current);
      shown.current = null; waited.current = null;
    };
  }, [intent]);

  const close = async (): Promise<void> => {
    setSecret("");
    const plan = shown.current;
    shown.current = null; waited.current = null;
    if (subject !== undefined) awaitAnswer(subject, undefined);
    if (plan !== null && !await turnDown(plan)) {
      setPlanned(null);
      setMessage("Connect could not cancel the change it planned. Nothing was written, and the plan runs out by itself within five minutes.");
      return;
    }
    onClose();
  };
  const run = async (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): Promise<unknown> => {
    setBusy(true); setMessage(null); setTrouble(null);
    try { return await transport.action(envelope(actionId, operation, input)); }
    catch (error) { setMessage(operation === "commit" && input.decision === "approve" && mayHaveRun(error) ? LOST : errorText(error)); await refresh(); return undefined; }
    finally { setBusy(false); }
  };
  /* A browser that did not open leaves the link here, to copy or to open again. */
  const opened = async (url: string): Promise<boolean> => {
    if (await transport.openAuthorization(url).catch(() => false)) return true;
    setTrouble({ reason: "browser", url }); setMessage("Your browser did not open.");
    return false;
  };
  const pasteKey = () => { setSecret(""); requestAnimationFrame(() => document.getElementById("cer-key")?.focus()); };
  const settle = async (result: unknown, cancelled = false): Promise<void> => {
    if (result === undefined) return;
    if (cancelled) { await close(); return; }
    const outcome = disposition(result, intent.kind === "package_action");
    const held = confirmed.current;
    confirmed.current = null;
    /* A harness change that did not finish says why in its answer only, so the harness page keeps those words beside Repair until a change settles. */
    if (intent.kind === "agent_action" && intent.command !== "update") heardRepair(intent.agentId, outcome.kind === "success" ? undefined : record(result)?.reason === "apply_failed" && typeof record(result)?.detail === "string" ? String(record(result)?.detail) : undefined);
    if (stepped) {
      const kept = record(result)?.runningHarness === "kept_working" ? `${intent.label} windows that are open now keep working.` : undefined;
      const after = restartWords(intent.label, result) ?? kept;
      setRepairEnd(outcome.kind === "success" ? { ok: true, ...(after ? { after } : {}) } : { ok: false, message: outcome.message ?? "Connect stopped the repair." });
      if (outcome.kind === "success" && seenRef.current !== undefined) return;
    }
    if (outcome.kind === "success" && held !== null && readersChange(intent)) { const lines = seesAfter(intent, held.plan, result); setDone({ say: lines.length && intent.command !== "release_copy" ? "Done. Who sees it now:" : "Done.", lines }); return; }
    /* Letting go of copies can stop part way; the copies still managed can be let go of again from the page. */
    const partly = partlyReleased(result);
    if (partly !== null) { setDone({ say: partly.say, lines: partly.lines, partial: true, ...(partly.allReleased && intent.kind === "package_action" && intent.command === "disable" ? { next: afterRelease(intent, partly.lifecycle) } : {}) }); return; }
    /* An attach or detach that moved Skills says where each went, and a change that gave a running harness a new pass says to restart it, before the sheet closes. */
    if (outcome.kind === "success" && intent.kind === "agent_action") {
      const skills = [...skillsGot(intent.label, intent.agentId, result), ...skillsLost(intent.label, intent.agentId, result)];
      const restart = restartWords(intent.label, result);
      if (skills.length || restart !== undefined) { setDone({ say: [intent.newPass ? `${intent.label} has a new pass.` : "Done.", restart, skills.length ? "Its Skills:" : undefined].filter(Boolean).join(" "), lines: skills }); return; }
    }
    if (outcome.kind === "success") { if (quiet && (intent.kind === "agent_action" || intent.kind === "add_tool_source")) toast(intent.kind === "agent_action" ? `${intent.label} is attached` : `${label.trim() || source} is connected`, { id: inPlaceId(intent) }); await close(); return; }
    /* An outside app is attached once it uses the details, so the sheet only shows them: asking again would change nothing. */
    if (outcome.kind === "pending" && outcome.detail !== undefined) { setContinuation(outcome.detail); setDone({ say: outcome.message ?? "", lines: [] }); return; }
    const again = outcome.kind === "failure" && intent.kind !== "resume_approval" && REPLAN.includes(String(record(result)?.reason));
    setReplan(again ? String(record(result)?.reason) : false);
    if (outcome.kind === "failure" && intent.kind === "package_action" && !again) setSpent(true);
    setContinuation(outcome.detail ?? null);
    const reason = record(result)?.reason;
    const fixed = outcome.kind === "failure" ? fixSaid(reason, record(result)?.detail) : undefined;
    setTrouble(fixed === undefined ? null : { reason: String(reason) });
    setMessage(fixed ?? outcome.message ?? "Connect is waiting for another step.");
    if (reason === "credential_rejected" && fixed !== undefined) pasteKey();
    if (outcome.url !== undefined) await opened(outcome.url);
  };
  /* A Claude plan signs in only through Claude Code's own sign in, never through Connect. */
  const viaClaudeCode = intent.kind === "add_model" && intent.signIn?.profile === "claude_code" && way === "plan";
  const signIn = intent.kind === "add_model" && intent.signIn && way === "plan" && intent.signIn.profile !== "claude_code" ? OAUTH_SUBSCRIPTIONS[intent.signIn.profile] : undefined;
  /* A tool source over http may sign in machine to machine with a client ID and secret instead of a key. */
  const signsIn = intent.kind === "add_tool_source" && ["mcp", "openapi", "graphql"].includes(protocol);
  /* A Google Discovery source sends only a sign in, never an API key, so it asks for none. */
  const keyless = intent.kind === "add_tool_source" && protocol === "discovery";
  const machine = useMemo(() => way === "client" && (signsIn || intent.kind === "edit_connection" && intent.clientCredentials) ? clientCredential(client, savedClient) : undefined, [client, intent, savedClient, signsIn, way]);
  const draft = useMemo(() => {
    const typed = intent.kind === "edit_connection" && intent.environment ? environmentText(secret) ?? "" : secret;
    const credential = typed ? { kind: "api_key" as const, value: typed } : { kind: "none" as const };
    if (intent.kind === "add_model") {
      const named = label.trim() ? { label: label.trim() } : {};
      const vertex = way === "account" ? serviceAccountInput(keyFile) : undefined;
      if (way === "account") return vertex && { actionId: "connections.add", label: vertex.provider, input: { ...vertex, authorityId, ...named } };
      if (signIn === undefined) return { actionId: "connections.add", label: provider.trim() || "the provider", input: { kind: "add_model", authorityId, provider: provider.trim(), endpoint: endpoint.trim(), ...named, ...(intent.wireProfile ? { wireProfile: intent.wireProfile } : {}), credential } };
      // The callback that finishes a plan sign in listens on this Mac, so the connection stays here.
      const oauth = { kind: "oauth", provider: signIn.provider, subscriptionProfile: signIn.profile, authorizationEndpoint: signIn.authorizationEndpoint, tokenEndpoint: signIn.tokenEndpoint, clientId: signIn.publicClientId, scopes: signIn.scopes, authorizationParameters: signIn.authorizationParameters, ...(signIn.grant === undefined ? {} : { grant: signIn.grant }) };
      return { actionId: "connections.add", label: signIn.provider, input: { kind: "add_model", authorityId: "local", provider: signIn.provider, endpoint: signIn.modelEndpoint, ...named, credential: oauth } };
    }
    if (intent.kind === "add_tool_source") return { actionId: "connections.add_tool_source", label: "tool source", input: { kind: "add_tool_source", authorityId, protocol, source: source.trim(), ...(label.trim() ? { label: label.trim() } : {}), credential: machine ?? (secret && !keyless ? credential : ownClientCredential(own) ?? { kind: "detect" }) } };
    if (intent.kind === "reauthorize" || intent.kind === "disconnect") return { actionId: intent.kind === "reauthorize" ? "connections.reauthorize" : "connections.disconnect", label: intent.label, input: { kind: intent.kind, authorityId: intent.authorityId, connectionId: intent.connectionId, ...(intent.kind === "reauthorize" ? ownClientChange(own) : {}) } };
    if (intent.kind === "edit_connection") return { actionId: "connections.edit", label: intent.label, input: { kind: "edit_connection", authorityId: intent.authorityId, connectionId: intent.connectionId, ...(source.trim() === intent.address ? {} : { address: source.trim() }), ...(machine ? { credential: machine } : secret ? { credential } : {}) } };
    if (intent.kind === "agent_action") return { actionId: intent.command === "update" ? "agents.update" : "agents.attach", label: intent.label, input: { kind: intent.command, agentId: intent.agentId, ...(intent.newPass ? { newPass: true } : {}) } };
    if (intent.kind === "access_change") return { actionId: "toolkits.configure", label: intent.access.ownerLabel, input: accessCommand(intent.access, accessSelected, accessLimits) };
    if (intent.kind === "workbench_update") return { actionId: "workbench.update", label: "Harness Orchestration Pane", input: {} };
    if (intent.kind === "package_install") return { actionId: "packages.install", label: intent.label, input: { kind: "install", source: intent.source, label: intent.label, license: intent.license, desiredState: intent.desiredState ?? "enabled" } };
    if (intent.kind === "package_action") {
      const input: Record<string, unknown> = { kind: intent.command, packageId: intent.packageId, revision: intent.revision };
      if (intent.command === "install" || intent.command === "update") {
        const source = intent.source;
        if (source === undefined || intent.license === undefined) return null;
        const parsed = packageSourceInput(source);
        if (parsed === undefined) return null;
        Object.assign(input, { source: parsed, label: intent.label, license: intent.license, ...(intent.command === "install" ? { desiredState: intent.desiredState ?? "enabled" } : {}) });
      }
      if (intent.command === "set_targets") {
        if (!intent.agentIds?.length) return null;
        input.agentIds = intent.agentIds;
      }
      if (intent.command === "release_copy") {
        if (intent.target === undefined) return null;
        input.agentId = intent.target;
      }
      return { actionId: "packages.install", label: intent.label, input };
    }
    return null;
  }, [accessLimits, accessSelected, authorityId, endpoint, intent, keyless, label, machine, own, protocol, provider, secret, keyFile, signIn, source, way]);
  /* A harness change with no lines to show cannot be confirmed: the owner
     would approve writes they were never shown. */
  const unlisted = intent.kind === "agent_action" && planned !== null && planned.changes.length === 0;
  const readerLines = planned && readersChange(intent) ? <><p className="ask">Who will see it:</p><ul className="lines">{seesBefore(intent, planned.plan).map((line) => <li key={line}>{line}</li>)}</ul></> : null;
  const skillLines = planned && intent.kind === "agent_action" ? skillsToGet(intent.label, planned.plan) : [];
  const lostLines = planned && intent.kind === "agent_action" ? skillsToLose(intent.label, planned.plan) : [];
  const changeLines = planned?.changes.length ? <><p className="ask">What changes:</p><ul className="lines">{planned.changes.map((line) => <li key={line}>{line}</li>)}</ul></> : null;
  /* Each of these may save a sign in or a key, so each says why the keychain
     cannot take one where the owner would act. A missing or locked one leaves
     only Try again and Close. Connect looks at the keychain again when the
     sheet opens and on Try again, so an owner who has just unlocked it goes on
     without a restart. */
  const keychainSay = keychain && (intent.kind === "add_model" || intent.kind === "add_tool_source" || intent.kind === "reauthorize" || intent.kind === "edit_connection" && (intent.keyed || intent.clientCredentials)) && !("unavailableReason" in intent && intent.unavailableReason) ? keychain : undefined;
  const blocked = keychainSay?.blocks === true;
  const [checking, setChecking] = useState(false);
  const checkKeychain = () => { setChecking(true); void refresh().finally(() => setChecking(false)); };
  useEffect(() => { if (blocked) checkKeychain(); }, [intent]);
  const valid = intent.kind === "reauthorize" ? ownClientChange(own) !== undefined : intent.kind === "edit_connection" && intent.environment ? environmentText(secret) !== undefined : intent.kind === "edit_connection" ? Boolean(source.trim()) && (source.trim() !== intent.address || Boolean(secret) || machine !== undefined) : intent.kind === "add_model" ? !intent.unavailableReason && (signIn !== undefined || (way === "account" ? serviceAccountInput(keyFile) !== undefined : Boolean(provider.trim() && endpoint.trim()))) : intent.kind === "add_tool_source" ? !intent.unavailableReason && Boolean(source.trim()) && (way !== "client" || !signsIn || machine !== undefined) && (own === null || ownClientCredential(own) !== undefined) : intent.kind === "agent_action" ? !intent.unavailableReason && !unlisted : intent.kind === "access_change" ? intent.access.targets.some((target) => target.disabledReason === undefined) : intent.kind === "workbench_open" ? !intent.unavailableReason && Boolean(agentId) : intent.kind === "workbench_update" || intent.kind === "skill_import" ? !intent.unavailableReason : intent.kind === "lifecycle" || intent.kind === "package_action" || intent.kind === "package_install" || intent.kind === "product_update" ? !intent.unavailableReason : true;
  const prepare = async (newest: () => boolean = () => true): Promise<Pending | "expired" | undefined> => {
    if (!draft) return undefined;
    const plan = await run(draft.actionId, "prepare", draft.input);
    setSecret("");
    const value = record(plan);
    if (!value) return undefined;
    if (value.status === "expired") return "expired";
    if (typeof value.planId !== "string" || typeof value.planDigest !== "string") {
      if (!newest()) return undefined;
      const guide = ownClientOf(value);
      setOwn((held) => held ?? guide);
      /* The guide is the fix, so it stands alone until a client is pasted. */
      if (guide && !ownClientCredential(own)) { setMessage(null); return undefined; }
      const fixed = fixSaid(value.reason, value.detail);
      if (fixed !== undefined) setTrouble({ reason: String(value.reason) });
      setMessage(fixed ?? (typeof value.cause === "string" && typeof value.fix === "string" ? `${value.cause} ${value.fix}` : intent.kind === "add_model" && value.reason === "invalid_command" ? "Connect cannot use that address. Type the full address, such as https://api.example.com/v1." : typeof value.reason === "string" ? planRefusal(value.reason, typeof value.detail === "string" ? value.detail : undefined, value.schema === "PackagePlanV1") : "Connect sent back a plan it could not use, so nothing changed. Try again. If it happens again, restart Connect."));
      return undefined;
    }
    if (draft.actionId === "toolkits.configure" && (value.schema !== "ToolkitPlanV1" || value.status !== "ready" || !value.planId || !value.planDigest || !sameCommand(draft.input, value.command))) {
      setRaised(null);
      setMessage("Connect couldn’t match the access rules to your choices. Close this sheet and review them again.");
      return undefined;
    }
    return { label: draft.label, actionId: draft.actionId, planId: value.planId, planDigest: value.planDigest, plan };
  };
  /* The person already chose this change by pressing its button, so the plan
     Connect makes is approved in the same step. The daemon still checks it. */
  const go = async () => {
    setGoing(true); setReplan(false);
    try {
      const lost = lostApproval();
      if (lost !== undefined) { confirmed.current = plannedOf(lost); await decide(lost, "approve"); return; }
      const open = waited.current;
      waited.current = null;
      if (open !== null) {
        shown.current = null;
        if (plannedOf(open).expiresAtMs > Date.now() + 5_000) { confirmed.current = plannedOf(open); await decide(open, "approve"); return; }
        void turnDown(open);
      }
      if (keyRequired && !secret.trim()) { pasteKey(); setMessage("Enter your API key again to retry."); return; }
      if (!previewed) { const plan = await prepare(); if (typeof plan === "object") await decide(plan, "approve"); return; }
      /* Without a plan, or with one about to run out, make it again and show
         its lines, since they may now differ. */
      const held = planned;
      if (held === null || held.expiresAtMs <= Date.now() + 5_000) {
        const before = shown.current;
        await show();
        if (shown.current !== null && shown.current !== before) setMessage("That plan ran out, so Connect made it again. Check it, then confirm.");
        return;
      }
      shown.current = null; setPlanned(null);
      confirmed.current = held;
      await decide(held, "approve");
    }
    finally { setGoing(false); }
  };
  const prepareSkill = async () => {
    setBusy(true); setMessage(null);
    try {
      const plan = await transport.prepareSkillImport();
      const value = record(plan);
      if (!value || typeof value.planId !== "string" || typeof value.planDigest !== "string") {
        setMessage(typeof value?.reason === "string" ? planRefusal(value.reason, typeof value.detail === "string" ? value.detail : undefined, value.schema === "PackagePlanV1") : "Connect could not read that skill folder. Choose a folder with a SKILL.md file in it.");
        return;
      }
      const planLabel = typeof value.label === "string" ? value.label : "skill";
      setPending({ label: planLabel, actionId: "packages.install", planId: value.planId, planDigest: value.planDigest, plan });
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  };
  const decide = async (pending: Pending, decision: Decision) => {
    if (stepped && decision === "approve") { setRepairPlan(pending.planId); setRepairEnd(undefined); }
    const result = await run(pending.actionId, "commit", { planId: pending.planId, planDigest: pending.planDigest, decision, ...(recovering && decision === "approve" ? { recoveryChoice: recovery } : {}) });
    /* With no answer, the sheet says what was lost in its usual words. */
    if (stepped && result === undefined) setRepairPlan(null);
    if (decision === "approve" && subject !== undefined) awaitAnswer(subject, result === undefined ? pending : undefined);
    /* Closing the sheet turns a waiting plan down. */
    if (decision === "approve" && record(result)?.reason === BUSY) {
      // An editable access sheet can change the rules and scopes before retry.
      // Replan from that draft rather than submitting a previously refused choice.
      if (intent.kind === "access_change") { await turnDown(pending); setRaised(null); }
      else { waited.current = pending; shown.current = pending; }
    }
    setPending(null); setSecret("");
    await refresh();
    // A plan sign in keeps its plan, so Connect can finish it once the browser is done.
    const value = record(result);
    if (decision === "approve" && value?.status === "authorization_pending" && typeof value.authorizationUrl === "string" && (pending.actionId === "connections.add" || pending.actionId === "connections.add_tool_source" || pending.actionId === "connections.reauthorize")) {
      const missed = !await transport.openAuthorization(value.authorizationUrl).catch(() => false);
      setWaiting({ ...(missed ? { missed: value.authorizationUrl } : {}), actionId: pending.actionId, planId: pending.planId, planDigest: pending.planDigest, label: label.trim() || (typeof record(record(pending.plan)?.command)?.label === "string" ? String(record(record(pending.plan)?.command)?.label) : pending.label), ...(intent.kind === "reauthorize" ? { connectionId: intent.connectionId } : {}) });
      return;
    }
    if (decision === "approve" && intent.kind === "access_change" && disposition(result).kind === "success") {
      if (value?.schema !== "ToolkitResultV1" || value.status !== "applied" || value.planId !== pending.planId || value.lifecycleState !== "active" ||
          value.toolkitId !== intent.access.toolkit.toolkitId || value.generation !== intent.access.toolkit.generation + 1) {
        setRaised(null);
        setDone({ partial: true, say: "Connect couldn’t confirm the updated rules. Review access before trying again. Individual tool selections weren’t sent.", lines: [] });
        return;
      }
      const missed: string[] = [];
      for (const target of intent.access.targets) {
        if (target.authorityId !== "local" || target.disabledReason !== undefined || !(accessSelected[targetKey(target)] ?? target.selected)) continue;
        const agentId = intent.access.kind === "agent" ? intent.access.ownerId : target.agentId;
        const picked = agentId === undefined ? undefined : scopeDraft[scopeKey(agentId, target.connectionId)];
        if (agentId !== undefined && picked !== undefined && !await holds?.setToolScope(agentId, target.connectionId, picked.kind, picked.names, picked.always)) missed.push(target.label);
      }
      if (missed.length) {
        confirmed.current = null;
        setRaised(null);
        setDone({ partial: true, say: "Access rules saved. Connect couldn’t confirm these tool selections. Close this sheet and review them before using the connection.", lines: missed });
        return;
      }
    }
    await settle(result, decision === "deny");
  };
  /* The doctor's fix runs as a new Repair of the same harness, so its steps and tests show again. */
  const applyFix = async (fix: RepairFixV1): Promise<void> => {
    if (intent.kind !== "agent_action") return;
    const plan = record(await run("agents.attach", "prepare", { kind: "repair", agentId: intent.agentId, ...(fix === "new_pass" ? { newPass: true } : {}) }));
    if (typeof plan?.planId !== "string" || typeof plan.planDigest !== "string") { setRepairEnd({ ok: false, message: "Connect could not plan the fix. Try again." }); return; }
    await decide({ label: intent.label, actionId: "agents.attach", planId: plan.planId, planDigest: plan.planDigest, plan }, "approve");
  };
  const direct = async (decision?: Decision, remember?: true | "session") => {
    if (intent.kind === "disconnect" && intent.browser) {
      const result = record(await run("browser.remove", "commit", { connectionId: intent.connectionId }));
      if (!result) return;
      await refresh();
      if (result.schema !== "BrowserSetupStatusV1" || result.setUp !== false) {
        toast(record(result.problem)?.reason === "Browser changed" ? "Browser changed. Review the connection before removing it." : "Browser removal did not finish. Choose Remove again.");
      }
      await close(); return;
    }
    if (intent.kind === "resume_approval") {
      const result = await run("invocations.resume", "resume", { authorityId: intent.authorityId, invocationId: intent.invocationId, continuationId: intent.continuationId, decision, ...(remember ? { remember } : {}) });
      await refresh(); await settle(result, decision === "deny"); return;
    }
    if (intent.kind === "workbench_open") {
      const result = await run("workbench.open", "commit", { agentKind: agentId });
      await refresh();
      const pid = record(result)?.terminalPid;
      if (typeof pid === "number" && disposition(result).kind === "success" && await showTerminal(pid) === false) { setInTerminal(true); return; }
      await settle(result); return;
    }
    if (intent.kind === "lifecycle") {
      const result = await run("product.lifecycle", "commit", { action: intent.action });
      if (result !== undefined) await refresh();
      await settle(result);
    }
  };

  const primary = () => {
    if (intent.kind === "workbench_open" || intent.kind === "lifecycle" || (intent.kind === "disconnect" && intent.browser)) return direct();
    if (intent.kind === "skill_import") return prepareSkill();
    if (intent.kind === "resume_approval") return direct("approve");
    if (intent.kind === "access_change" && raised === null) {
      const lines = raisedAccess(intent.access, accessSelected, accessLimits);
      for (const target of intent.access.targets) {
        const agent = intent.access.kind === "agent" ? intent.access.ownerId : target.agentId;
        if (!agent || target.authorityId !== "local" || target.disabledReason || !(accessSelected[targetKey(target)] ?? target.selected)) continue;
        const picked = scopeDraft[scopeKey(agent, target.connectionId)];
        if (!picked) continue;
        const saved = holds?.toolScope(agent, target.connectionId);
        if (saved && (saved.ended || saved.kind !== "all" && (saved.kind !== picked.kind || picked.kind === "selected" && picked.names.some(name => !saved.names.includes(name))))) {
          const scope = picked.kind === "all" ? "all tools" : picked.kind === "read" ? "read-only tools" : "the selected tools";
          lines.push(`${target.label}: ${saved.ended ? "restore access to" : "change the selection to"} ${scope}.`);
        }
        const always = picked.always;
        if (!always) continue;
        const before = holds?.alwaysAllowed(agent, target.connectionId) ?? [];
        const added = target.actions.filter(action => always.includes(action.operationKey) && !before.includes(action.operationKey));
        if (added.length) lines.push(`${target.label}: always allow ${added.map(action => action.label).join(", ")}.`);
      }
      if (lines.length) { setRaised([...new Set(lines)]); return; }
    }
    return go();
  };
  const leave = () => { if (!running()) void close(); };
  useEffect(() => {
    if (!quiet) return;
    /* A service that needs a key, a sign in or a choice opens its sheet; one that needs none just connects. */
    if (message !== null || own !== null || waiting !== null || blocked || unlisted || lostLines.length) { toast.dismiss(inPlaceId(intent)); setQuiet(false); return; }
    if (intent.kind === "add_tool_source") { if (!tried.current) { tried.current = true; toast(workingLabel(intent), { id: inPlaceId(intent) }); once(go); } return; }
    if (intent.kind !== "agent_action") return;
    if (done !== null) { toast(`${intent.label} is attached`, { id: inPlaceId(intent), description: [done.say, ...done.lines].join(" ") }); void close(); return; }
    if (planned !== null && !going) { toast(AGENT_WORKING[intent.command], { id: inPlaceId(intent) }); once(go); }
  }, [quiet, planned, message, own, done, waiting, blocked]);
  // A busy retry already owns a prepared plan. Only a new plan needs another key.
  const keyRequired = intent.kind === "add_model" && intent.needsKey && way === "key";
  const missingKey = keyRequired && !refused && !secret.trim();
  const noReads = (target: AccessTarget) => target.disabledReason === undefined && (accessSelected[targetKey(target)] ?? target.selected) &&
    (accessLimits[targetKey(target)] ?? target.limit) === "read" && !(target.mixed && accessLimitChoice === "mixed") && !target.actions.some(action => action.sourceFloor === "allow");
  const tooManyRules = draft?.actionId === "toolkits.configure" && "rules" in draft.input && Array.isArray(draft.input.rules) && draft.input.rules.length > 256;
  const invalidScope = intent.kind === "access_change" && intent.access.targets.some(target => {
    const agent = intent.access.kind === "agent" ? intent.access.ownerId : target.agentId;
    if (!agent || target.authorityId !== "local" || target.disabledReason || !(accessSelected[targetKey(target)] ?? target.selected)) return false;
    const picked = scopeDraft[scopeKey(agent, target.connectionId)];
    return picked && [picked.names, picked.always ?? []].some(list => list.length > 500 || list.some(name => !name.length || name.length > 256));
  });
  const emptyAccess = intent.kind === "access_change" && (tooManyRules || invalidScope || intent.access.targets.some(noReads));
  const submit = (event: FormEvent) => { event.preventDefault(); if (!viaClaudeCode && !busy && !going && !working && valid && !missingKey && !emptyAccess && !blocked && !spent) once(primary); };
  const pressed = (label: string) => working ? <><span className="spin" aria-hidden="true" />{workingLabel(intent)}</> : label;
  const say = (text: string) => <p className="ask">{text}</p>;
  const warn = (text: string) => <WarnNote>{text}</WarnNote>;
  const note = (reason: string | undefined, text: string) => reason ? warn(reason) : say(text);
  /* An edited copy settled on the way to removing its Package leads back to the removal. */
  const removeNext = intent.kind === "package_action" && intent.thenRemove && onSwitch ? (({ target: _target, agentIds: _targets, thenRemove: _then, ...rest }) => ({ ...rest, command: "uninstall" as const }))(intent) : undefined;
  const select = (id: string, text: string, value: string, set: (value: string) => void, options: readonly (readonly [string, string])[]) =>
    <Box id={id} label={text}><Select value={value} onValueChange={set}><SelectTrigger id={id}><SelectValue /></SelectTrigger><SelectContent>{options.map(([key, word]) => <SelectItem key={key} value={key}>{word}</SelectItem>)}</SelectContent></Select></Box>;
  /* A provider or service picked from the list already has its address and
     name, so its sheet asks for the key alone and keeps the rest one press away. */
  const listed = (intent.kind === "add_model" && Boolean(intent.endpoint)) || (intent.kind === "add_tool_source" && Boolean(intent.source) && intent.protocol !== undefined);
  const unfolded = !listed || more;
  /* A failed add says Try again, whatever its first button said. */
  const retry = message !== null && trouble?.reason !== "browser" && (intent.kind === "add_model" || intent.kind === "add_tool_source");
  /* A key goes only to the address it was added with; each protocol refuses to send it anywhere else. */
  const keyHost = hostOfAddress((intent.kind === "add_model" ? endpoint : source).trim()) || undefined;
  /* A place whose own docs name the page that hands out a key offers that page beside the key. */
  const keyUrl = intent.kind === "add_model" || intent.kind === "add_tool_source" ? intent.keyUrl : undefined;
  const fixButton = (word: string, act: () => unknown) => <button className="pill" type="button" onClick={() => void act()}>{word}</button>;
  const keyInput = <input id="cer-key" value={secret} onChange={(event) => setSecret(event.target.value)} type="password" required={keyRequired && !refused} autoComplete="off" />;
  const keyBox = <Box id="cer-key" label={(intent.kind === "add_model" && intent.needsKey) || keyUrl || trouble?.reason === "credential_rejected" ? "API key" : intent.kind === "edit_connection" ? "New API key (optional)" : "API key (optional)"} note={keyHost ? `Saved in ${KEYCHAIN}. Sent only to ${keyHost}.` : `Saved in ${KEYCHAIN}.`}>{keyUrl ? <span className="key-line">{keyInput}{fixButton("Get a key", () => opened(keyUrl))}</span> : keyInput}</Box>
  const app = intent.kind === "add_model" ? LOCAL_APPS.find((name) => name === intent.provider) : undefined;
  /* The failures Connect knows the fix for, each said in one line. */
  const fixSaid = (reason: unknown, detail: unknown): string | undefined => {
    if (reason === "credential_rejected" && way === "key") return `${(intent.kind === "add_model" ? provider : label).trim() || keyHost || "The service"} did not accept that key.`;
    if (reason === "verification_failed" && app !== undefined) return `${app} is not running on ${THIS_MAC}.`;
    if (reason === "apply_failed" && detail === undefined && intent.kind === "add_model" && signIn !== undefined) return `The sign in could not start. Close other ${intent.signIn?.plan ?? signIn.provider} sign in windows, then try again.`;
    return undefined;
  };
  const fix = trouble === null ? undefined
    : trouble.reason === "browser" && trouble.url !== undefined ? <><CopyName name={trouble.url} label="Copy link" className="pill" />{fixButton("Open again", async () => { if (await opened(trouble.url!)) { setTrouble(null); setMessage(null); } })}</>
    : trouble.reason === "credential_rejected" ? fixButton("Paste a new key", pasteKey)
    : trouble.reason === "verification_failed" && app !== undefined && transport.openApp ? fixButton(`Open ${app}`, async () => { if (!await transport.openApp?.(app)) { setTrouble(null); setMessage(`${app} is not installed on ${THIS_MAC}.`); } })
    : undefined;
  const moreRow = <button type="button" className="a-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Fewer options" : "More options"}</button>;
  const wayRow = signsIn ? <div className="field"><label id="cer-sign">How to connect</label><div className="seg" role="group" aria-labelledby="cer-sign">{([["key", "API key"], ["client", "Client ID and secret"]] as const).map(([key, word]) => <button key={key} type="button" aria-pressed={way === key} onClick={() => setWay(key)}>{word}</button>)}</div></div> : null;
  const credentialBox = keyless ? null : <>{wayRow}{signsIn && way === "client" ? <ClientCredentialsFields draft={client} onDraft={setClient} /> : keyBox}</>;
  const keyFirst = listed ? <div className="field-acts">{credentialBox}{moreRow}</div> : null;

  if (quiet) return null;
  if (intent.kind === "product_update" && !intent.unavailableReason) return <Sheet label={intentTitle(intent)} onClose={close}><ProductUpdate transport={transport} onDone={close} /></Sheet>;
  if (waiting) return <Sheet label={intentTitle(intent)} onClose={close}><SignInWait title={intentTitle(intent)} waiting={waiting} connections={connections} transport={transport} refresh={refresh} onDone={close} onPlanAgain={() => { setWaiting(null); return go(); }} onBack={own ? () => { setWaiting(null); setOwn({ ...own, clientSecret: "" }); } : undefined} /></Sheet>;
  if (intent.kind === "workspace") return <Sheet label={intentTitle(intent)} onClose={close}><Workspaces intent={intent} transport={transport} onSwitch={onSwitch} onDone={close} /></Sheet>;
  if (intent.kind === "answer_question") return <Sheet label={intentTitle(intent)} onClose={close}><HarnessQuestion question={intent.question} transport={transport} onDone={close} /></Sheet>;
  if (intent.kind === "agent_import") return <Sheet label={intentTitle(intent)} onClose={close}><AgentImport transport={transport} refresh={refresh} onDone={close} /></Sheet>;
  return <Sheet label={intentTitle(intent)} onClose={leave}>
    <div className="panel" aria-label={intentTitle(intent)}>
      <div className="body-top"><h3>{pending ? `Add ${pending.label}` : raised ? "Give more access" : intentTitle(intent)}</h3></div>
      {repairShown && intent.kind === "agent_action" ? <RepairProgress name={intent.label} seen={repairSeen} end={repairEnd} onTryAgain={() => { setRepairPlan(null); setRepairEnd(undefined); setMessage(null); setTrouble(null); void show(); }} onApplyFix={(fix) => void applyFix(fix)} onClose={leave} /> : <>
      {message ? <WarnNote fix={fix}>{message}</WarnNote> : null}
      {continuation ? handoff(continuation).map(([id, text, value]) => <Box key={id} id={id} label={text}><span className="copy-line"><input id={id} readOnly value={value} onFocus={(event) => event.target.select()} /><button className="pill" type="button" onClick={() => void navigator.clipboard.writeText(value)}>Copy</button></span></Box>) : null}
      {done ? <section className="scroll">
        {say(done.say)}
        {done.lines.length ? <ul className="lines">{done.lines.map((line) => <li key={line}>{line}</li>)}</ul> : null}
        <div className="note-acts">{done.next && onSwitch ? <button className="cta" type="button" onClick={() => onSwitch(done.next!.intent)}>{done.next.label}</button> : removeNext && !done.partial ? <button className="cta" type="button" onClick={() => onSwitch?.(removeNext)}>{`Remove ${removeNext.label}`}</button> : null}<button className="pill" type="button" onClick={leave}>Close</button></div>
      </section> : inTerminal ? <section className="scroll">
        {say("The harness is open in Terminal, behind this window. Click Terminal in the Dock to see it.")}
        <div className="note-acts"><button className="pill" type="button" onClick={leave}>Close</button></div>
      </section> : pending ? <section className="scroll">
        {say(`${pending.label} comes from the folder you chose. Once you add it, your harnesses can use it.`)}
        <div className="note-acts"><button className="cta" type="button" aria-busy={working} disabled={busy || working} onClick={() => once(() => decide(pending, "approve"))}>{pressed(`Add ${pending.label}`)}</button><button className="pill" type="button" disabled={busy || working} onClick={() => once(() => decide(pending, "deny"))}>Cancel</button></div>
      </section> : raised ? <section className="scroll">
        {say("After you save, these rules apply within each harness’s tool selection. Always allow can skip a request. Other restrictions still apply.")}
        <ul className="lines">{raised.map((line) => <li key={line}>{line}</li>)}</ul>
        <div className="note-acts"><button className="cta" type="button" aria-busy={working} disabled={busy || going || working} onClick={() => once(go)}>{pressed("Give access")}</button><button className="pill" type="button" disabled={busy || going || working} onClick={() => setRaised(null)}>Back</button></div>
      </section> : <form className="scroll" onSubmit={submit}>
        {keychainSay ? <WarnNote role="status" fix={keychainSay.open && transport.openApp ? fixButton(keychainSay.open, () => transport.openApp?.("Keychain Access")) : undefined}><strong>{keychainSay.what}</strong> {keychainSay.todo}</WarnNote> : null}
        {blocked ? null : intent.kind === "add_model" ? intent.unavailableReason ? warn(intent.unavailableReason) : <>
          {intent.signIn || intent.serviceAccount ? <div className="field"><label id="cer-way">How to connect</label><div className="seg" role="group" aria-labelledby="cer-way">{(intent.signIn ? [["plan", intent.signIn.profile === "claude_code" ? "Sign in with Claude" : `Sign in with ${intent.signIn.plan}`], ["key", "API key"]] as const : [["key", "API key"], ["account", "Service account key"]] as const).map(([key, word]) => <button key={key} type="button" aria-pressed={way === key} onClick={() => { setWay(key); if (key === "key") requestAnimationFrame(() => document.getElementById("cer-key")?.focus()); }}>{word}</button>)}</div></div> : null}
          {way === "account" ? <ServiceAccountFields draft={keyFile} onDraft={setKeyFile} /> : viaClaudeCode ? <ClaudeSignIn transport={transport} refresh={refresh} onDone={leave} /> : signIn ? say(`Connect opens ${signIn.grant === "device_code" ? `the ${intent.signIn?.plan ?? "provider's"} sign in page` : new URL(signIn.authorizationEndpoint).host} in your browser. Sign in there, then come back here. The sign in stays on ${THIS_MAC}.`) : <>
            {keyFirst}
            {unfolded ? <>
              <Box id="cer-provider" label="Provider"><input id="cer-provider" value={provider} onChange={(event) => setProvider(event.target.value)} placeholder="For example, OpenAI" autoComplete="off" /></Box>
              <Box id="cer-endpoint" label="Address"><input id="cer-endpoint" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder="https://api.example.com/v1" autoComplete="url" spellCheck={false} /></Box>
            </> : null}
          </>}
          {signIn || way === "account" ? moreRow : null}
          {!viaClaudeCode && (signIn || way === "account" ? more : unfolded) ? <Box id="cer-label" label="Name (optional)"><input id="cer-label" value={label} onChange={(event) => setLabel(event.target.value)} autoComplete="off" /></Box> : null}
        </> : intent.kind === "add_tool_source" ? <>
          {intent.unavailableReason ? warn(intent.unavailableReason) : <>
            {own ? <OwnClientStep own={own} onOwn={setOwn} open={(address) => void opened(address)} source={source} /> : keyFirst}
            {unfolded ? <>
              <Box id="cer-source" label="Address"><input id="cer-source" value={source} onChange={(event) => { setSource(event.target.value); setOwn(null); if (!kindSet.current) setProtocol(kindOf(event.target.value)); }} placeholder="https://example.com/mcp" autoComplete="url" spellCheck={false} /></Box>
              {select("cer-kind", "Kind", protocol, (value) => { kindSet.current = true; setProtocol(value as ToolProtocolV1); }, [["mcp", "MCP server"], ["openapi", "OpenAPI"], ["graphql", "GraphQL"], ["discovery", "Google Discovery"], ["website", "Website"], ["custom", "Custom"]])}
            </> : null}
            {unfolded ? elsewhere(source, intent.domain) : null}
            {unfolded ? <Box id="cer-label" label="Name (optional)"><input id="cer-label" value={label} onChange={(event) => setLabel(event.target.value)} autoComplete="off" /></Box> : null}
          </>}
        </> : intent.kind === "edit_connection" && intent.environment ? <>
          {say("Put one NAME=value on each line. They replace the saved ones.")}
          <Box id="cer-env" label="Environment variables"><textarea id="cer-env" value={secret} onChange={(event) => setSecret(event.target.value)} placeholder="NAME=value" autoComplete="off" spellCheck={false} /></Box>
        </> : intent.kind === "edit_connection" ? <>
          {say("Connect checks the new details answer before it saves them. Calls and rules stay.")}
          <Box id="cer-source" label="Address"><input id="cer-source" value={source} onChange={(event) => setSource(event.target.value)} autoComplete="url" spellCheck={false} /></Box>
          {intent.clientCredentials ? <ClientCredentialsFields draft={client} onDraft={setClient} replacing={savedClient !== undefined} /> : intent.keyed ? keyBox : null}
        </> : intent.kind === "reauthorize" ? <>{say("Connect opens your browser so you can sign in to this service again.")}{own ? <OwnClientStep own={own} onOwn={setOwn} open={(address) => void opened(address)} /> : null}</>
          : intent.kind === "disconnect" ? say(intent.browser ? "Harnesses stop using Browser. If you installed Browse yourself, remove it in Chrome too." : intent.keeps ? `Connect forgets this sign in. ${intent.keeps} You can add it again later.` : `Harnesses stop using ${intent.label}, and Connect forgets its key or sign in. You can add it again later.`)
          : intent.kind === "agent_action" ? <>{working && AGENT_TESTING[agentStep(intent)] ? <p className="ask" role="status">{AGENT_TESTING[agentStep(intent)]}</p> : intent.newPass && !intent.unavailableReason ? null : note(intent.unavailableReason,intent.command === "attach_model" ? "Connect gives this harness your models now. You can add tools after you add a connection." : intent.command === "detach" ? `Connect takes its settings out of this harness. The harness stays on ${YOUR_MAC}.` : intent.command === "update" ? "Connect updates its settings in this harness." : intent.command === "repair" ? intent.repairWhy ?? "Connect puts its settings in this harness back the way it wrote them." : "Connect adds its settings to this harness so it can use your models and tools.")}
            {unlisted ? warn("Connect could not list what this change writes, so it cannot make it. Close this and try again.") : null}
            {changeLines}
            {skillLines.length ? <><p className="ask">Skills it gets:</p><ul className="lines">{skillLines.map((line) => <li key={line}>{line}</li>)}</ul></> : null}
            {lostLines.length ? <><p className="ask">Skills it loses:</p><ul className="lines">{lostLines.map((line) => <li key={line}>{line}</li>)}</ul></> : null}
          </>
          : intent.kind === "access_change" ? <>
            {say(`Choose which ${intent.access.kind === "agent" ? "connections this harness can use" : "harnesses can use this connection"}. Read only blocks changes. Ask first requests approval for changes unless you’ve chosen Always allow. Make changes follows your settings in Permissions.`)}
            {intent.access.sharedWith?.length ? say(`These rules also apply to ${intent.access.sharedWith.join(", ")}. Individual tool selections only affect ${intent.access.ownerLabel}.`) : null}
            {intent.access.kind === "connection" && intent.access.targets.filter(target => target.disabledReason === undefined).length > 1 ? say("Harnesses that share these access rules are selected together. Review their names before saving.") : null}
            <ul className="rows access-pick">{intent.access.targets.map((target) => {
              const id = targetKey(target);
              const checked = target.disabledReason === undefined ? accessSelected[id] ?? target.selected : target.selected;
              const limit = accessLimits[id] ?? target.limit;
              return <li key={`${target.agentId ?? "connection"}-${id}`} className="row">
                <label><Checkbox checked={checked} disabled={target.disabledReason !== undefined} onCheckedChange={(next) => setAccessSelected((current) => ({ ...current, [id]: next === true }))} /><span>{target.label}</span></label>
                <span className="thing-meta">{target.disabledReason ?? (!checked ? "No access" : noReads(target) ? "No read-only tools" : target.mixed && accessLimitChoice === "mixed" ? "Mixed" : limit === "read" ? "Read only" : limit === "ask" ? "Ask first" : "Can make changes")}</span>
              </li>;
            })}</ul>
            {select("cer-limit", "What can the ticked ones do?", accessLimitChoice, (value) => {
              setAccessLimitChoice(value as Limit | "mixed");
              setAccessLimits(value === "mixed" ? {} : Object.fromEntries(intent.access.targets.filter(target => target.disabledReason === undefined).map(target => [targetKey(target), value as Limit])));
            }, [["mixed", "Keep each as it is"], ["read", "Read only"], ["ask", "Ask first before changes"], ["write", "Make changes"]])}
            {tooManyRules ? <WarnNote role="status">This change would exceed the limit of 256 access rules. Choose fewer connections or keep the existing rules.</WarnNote>
              : invalidScope ? <WarnNote role="status">Choose up to 500 tools per list. Each tool name must be 1 to 256 characters.</WarnNote>
              : emptyAccess ? <WarnNote role="status">Read only gives no access to the marked items. Untick them or choose another access level.</WarnNote> : null}
            <ToolScopeRows control={{ ...intent.access, targets: intent.access.targets.filter(target => target.disabledReason === undefined).map(target => previewTarget(target, accessSelected[targetKey(target)] ?? target.selected, accessLimits[targetKey(target)])) }} draft={scopeDraft} onDraft={setScopeDraft} />
          </>
          : intent.kind === "resume_approval" ? intent.card ? <>{intent.card.reason ? say(intent.card.reason) : null}<ApprovalCard card={intent.card} /></> : say(intent.prompt)
          : intent.kind === "workbench_open" ? (intent.unavailableReason ? warn(intent.unavailableReason) : intent.candidates ? select("cer-agent", "Harness", agentId, setAgentId, [["", "Choose an attached harness"], ...intent.candidates.map((candidate) => [candidate.agentId, candidate.label] as const)]) : say("Connect asks you for a folder, then opens the harness there."))
          : intent.kind === "workbench_update" ? <>{note(intent.unavailableReason, intent.operation === "install" ? `The Harness Orchestration Pane lets your harnesses work side by side in one window. Connect installs it on ${THIS_MAC}.` : intent.operation === "repair" ? "Connect repairs how OpenCode opens in the Harness Orchestration Pane." : `Connect updates the Harness Orchestration Pane${intent.targetVersion ? ` to version ${intent.targetVersion}` : ""}.`)}{changeLines}</>
          : intent.kind === "skill_import" ? note(intent.unavailableReason, "Choose a folder with a SKILL.md file in it. Connect checks it and names the skill before you add it.")
          : intent.kind === "lifecycle" ? note(intent.unavailableReason, intent.action === "stop" ? "Harnesses lose their Connect models and tools until you start it again. Work in progress may stop. Nothing is deleted." : intent.action === "restart" ? "Work in progress may stop. Nothing is deleted, and Connect comes back on its own." : "Connect starts again with everything you set up.")
          : intent.kind === "product_update" ? note(intent.unavailableReason, "Connect checks for a newer version.")
          : intent.kind === "finish_sign_in" ? null
          : intent.kind === "package_install" ? note(intent.unavailableReason, `Connect installs ${intent.label} on ${THIS_MAC}. Your harnesses can use it once it is on.`)
          : <>
            {note(intent.unavailableReason, intent.command === "set_targets" || intent.command === "release_copy" ? targetsSay(intent) : takesOut(intent) ? `Connect takes the copies of ${intent.label} out of your harnesses' folders. It stays installed and off.` : PACKAGE_SAY[intent.command](intent.label))}
            {readerLines}
            {/* A harness that only reads a copy this takes out can be chosen as well here, before the owner approves. */}
            {planned && onSwitch && !spent ? losingReaders(intent, planned.plan).map((reader) => <div key={reader.agentId} className="note-acts"><button className="pill" type="button" onClick={() => onSwitch({ ...intent, agentIds: [...(intent.agentIds ?? []), reader.agentId] })}>{`Choose ${reader.name} as well`}</button></div>) : null}
            {intent.command === "uninstall" && planned ? <UninstallHeld intent={intent} plan={planned.plan} onSwitch={onSwitch} /> : null}
            {recovering && !intent.unavailableReason && !spent ? select("cer-recovery", "What should Connect do?", recovery, (value) => setRecovery(value as typeof recovery), [
              ["complete_original_generation", intent.desiredState === "disabled" ? "Finish turning it off" : intent.desiredState === "enabled" ? "Finish turning it on" : "Finish the change"],
              ["rollback_original_generation", "Put it back as it was before the change"],
            ]) : null}
          </>}
        {!blocked && ((intent.kind === "add_model" && !intent.unavailableReason && signIn === undefined && !viaClaudeCode) || (intent.kind === "add_tool_source" && !intent.unavailableReason)) ? <>
          {unfolded && account ? select("cer-where", "Keep it on", authorityId, (value) => setAuthorityId(value as AuthorityId), [["local", THIS_MAC_UP], ["enclavis", "Your Enclavis account"]]) : null}
          {listed || own ? null : credentialBox}
        </> : null}
        {viaClaudeCode ? null : <div className="note-acts">
          {blocked ? <button className="cta" type="button" aria-busy={checking} disabled={checking} onClick={checkKeychain}>{checking ? <><span className="spin" aria-hidden="true" />Checking</> : "Try again"}</button> : null}
          {unlisted || blocked || spent || held ? null : <button className="cta" type="submit" data-first={signIn ? "" : undefined} aria-busy={working} disabled={busy || going || working || !valid || missingKey || emptyAccess}>{pressed(replan === "generation_conflict" && intent.kind === "agent_action" ? `${actLabel(intent, undefined)} again` : replan ? "Plan again" : refused || retry ? "Try again" : actLabel(intent, signIn && intent.kind === "add_model" ? intent.signIn?.profile : undefined))}</button>}
          {/* Always allow on a harness's own ask covers that kind of call for that harness, and says so. */}
          {intent.kind === "resume_approval" && intent.authorityId !== "enclavis" && intent.card?.remember && intent.card.rememberLabel ? <button className="pill" type="button" disabled={busy || working} onClick={() => once(() => direct("approve", true))}>{intent.card.rememberLabel}</button>
            : intent.kind === "resume_approval" && intent.authorityId !== "enclavis" && intent.card?.remember ? <Menu>
            <MenuTrigger asChild><button className="pill" type="button" disabled={busy || working}>Always allow</button></MenuTrigger>
            <MenuContent align="start">
              <MenuItem onSelect={() => once(() => direct("approve", "session"))}>For this session</MenuItem>
              <MenuItem onSelect={() => once(() => direct("approve", true))}>Always</MenuItem>
            </MenuContent>
          </Menu> : null}
          {intent.kind === "resume_approval" ? <button className="pill" type="button" disabled={busy || working} onClick={() => once(() => direct("deny"))}>Deny</button> : null}
          {/* An ask about a file outside the harness's folder is asked each time, so no setting would answer it. */}
          {intent.kind === "resume_approval" && intent.card?.outside !== true ? <button className="pill" type="button" onClick={() => { const access = intent.card?.access; leave(); if (access) openScope(access.agentId, access.connection, intent.card?.harness); else openTrust(); }}>Edit permissions</button> : null}
          {/* An approval has three answers. Closing it is not one, so the way out shows only once Connect says why an answer did not land. */}
          {intent.kind === "resume_approval" && message === null ? null : <button className="pill" type="button" disabled={busy || going || working} onClick={leave}>{unlisted || blocked || spent || intent.kind === "resume_approval" ? "Close" : "Cancel"}</button>}
        </div>}
      </form>}
      </>}
    </div>
  </Sheet>;
}

/* An address from the catalogue may live on another host than the service it
   is listed under, such as a spec mirror. The owner sees that host, in plain
   words, before Connect adds it. */
const elsewhere = (source: string, domain: string | undefined): ReactNode => {
  const host = domain ? hostOfAddress(source.trim()) : undefined;
  return host && domain && !atOwnDomain(host, domain) ? <p className="field-note">This address is at {host}, not {domain}.</p> : null;
};

/** NAME=value lines as the JSON a local program's environment is kept in, or undefined while a line is not that. */
const environmentText = (text: string): string | undefined => {
  const pairs = text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line));
  return pairs.length > 0 && pairs.every((pair) => pair !== null) ? JSON.stringify(Object.fromEntries(pairs.map((pair) => [pair![1], pair![2]]))) : undefined;
};

/** What the other app needs to reach Connect, and nothing it does not. */
const handoff = (detail: Record<string, unknown>): (readonly [string, string, string])[] => {
  const text = (key: string) => typeof detail[key] === "string" ? detail[key] as string : "";
  const value = [text("authorizationScheme"), text("credential")].filter(Boolean).join(" ");
  return ([["handoff-address", "Address", text("endpoint")], ["handoff-header", "Header name", text("headerName")], ["handoff-value", "Header value", value]] as const).filter(([, , item]) => item);
};
