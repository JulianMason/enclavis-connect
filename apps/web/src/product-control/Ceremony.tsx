import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";

import type { ApprovalCardV1, ConnectionSnapshotV1, PackageSourceInputV1, ToolProtocolV1 } from "../../../../packages/connect/src/contracts/types";
import { OAUTH_SUBSCRIPTIONS } from "../../../../packages/connect/src/contracts/oauth-subscriptions";

import { atOwnDomain, hostOfAddress } from "../data/catalogue-address";
import { Checkbox } from "../ui/Checkbox";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/Menu";
import { WarnNote } from "../ui/Note";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/Select";
import { Sheet } from "../ui/Sheet";
import { openScope, scopeKey, ToolScopeRows, type ScopeDraft } from "../ui/ToolScope";
import { useHolds } from "./Holds";
import { useOnce } from "../ui/use-once";
import { showTerminal } from "../ui/workspaces-live";
import { AgentImport } from "./AgentImport";
import { ApprovalCard } from "./ApprovalCard";
import type { KeychainSaid } from "./keychain";
import { ProductUpdate } from "./ProductUpdate";
import { UninstallHeld } from "./UninstallHeld";
import { SignInWait, type SignInWaiting } from "./SignInWait";
import { Box, ClientCredentialsFields, clientCredential, clientDraftOf, type ClientDraft, type SavedClient } from "./ClientCredentials";
import { OwnClientStep, ownClientChange, ownClientCredential, ownClientOf, type OwnClient } from "./OwnClientStep";
import { EMPTY_SERVICE_ACCOUNT, ServiceAccountFields, serviceAccountInput } from "./ServiceAccount";
import { Workspaces } from "./Workspaces";
import { plain, planRefusal, rolledBack } from "./plain";
import { policyFor } from "./tool-words";
import { mayHaveRun } from "./transport";
import type { ControlTransport, LifecycleAcceptedV1, ProductControlEnvelope } from "./types";
import type { AccessControl, AccessTarget, Limit, PackageHarness, Thing } from "../data/types";
import { skillsGot, skillsLost, skillsToGet, skillsToLose } from "./attach-skills";
import { awaitAnswer, unanswered } from "./lost-approval";
import { openTrust } from "../ui/Trust";
import { heardRepair } from "./repair-said";
import { restartWords } from "./running-harness";
import { heldBack, losingReaders, partlyReleased, seesAfter, seesBefore, targetsSay, targetsTitle } from "./skill-readers";

type AuthorityId = "local" | "enclavis";
type Decision = "approve" | "deny";
type Pending = { readonly label: string; readonly actionId: string; readonly planId: string; readonly planDigest: string; readonly plan: unknown };
/** A prepared plan with the lines it will write, shown before it is confirmed. */
type Planned = Pending & { readonly changes: readonly string[]; readonly expiresAtMs: number };

/** A harness a workspace can name: whether it is attached, why it cannot open in a pane if it cannot, and how to attach it. */
export type WorkspaceHarness = { readonly agentId: string; readonly label: string; readonly thing: Thing; readonly attached: boolean; readonly needsRepair?: true; readonly refusal?: { readonly cause: string; readonly fix: string }; readonly attach: ProductIntent };

/** The only four connection changes the recovered web journeys can ask of ProductControl. */
export type ProductIntent =
  | { readonly kind: "add_model"; readonly provider?: string; readonly endpoint?: string; readonly label?: string; readonly authorityId?: AuthorityId; readonly wireProfile?: "anthropic_api" | "gemini_api"; readonly signIn?: { readonly profile: keyof typeof OAUTH_SUBSCRIPTIONS; readonly plan: string }; readonly needsKey?: true; /** Google Vertex AI also takes a service account key. */ readonly serviceAccount?: true; readonly unavailableReason?: string }
  | { readonly kind: "add_tool_source"; readonly protocol?: ToolProtocolV1; readonly source?: string; readonly domain?: string; readonly label?: string; readonly authorityId?: AuthorityId; readonly unavailableReason?: string; readonly inPlace?: true }
  | { readonly kind: "reauthorize"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string }
  | { readonly kind: "edit_connection"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string; readonly address: string; readonly keyed: boolean; readonly environment?: true; readonly clientCredentials?: true; readonly client?: SavedClient }
  | { readonly kind: "finish_sign_in"; readonly planId: string; readonly planDigest: string; readonly connectionId: string; readonly label: string }
  | { readonly kind: "disconnect"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string; readonly keeps?: string; readonly browser?: true }
  | { readonly kind: "agent_action"; readonly command: "attach" | "attach_model" | "detach" | "update" | "repair"; readonly agentId: string; readonly label: string; readonly newPass?: true; readonly unavailableReason?: string; readonly repairWhy?: string; readonly inPlace?: true }
  | { readonly kind: "access_change"; readonly access: AccessControl }
  | { readonly kind: "resume_approval"; readonly authorityId?: AuthorityId; readonly invocationId: string; readonly continuationId: string; readonly prompt: string; readonly card?: ApprovalCardV1 }
  | { readonly kind: "workbench_open"; readonly agentId?: string; readonly label?: string; readonly candidates?: readonly { readonly agentId: string; readonly label: string }[]; readonly unavailableReason?: string }
  | { readonly kind: "workspace"; readonly view: "new" | "all" | "resume"; readonly workspaceId?: string; readonly harnesses: readonly WorkspaceHarness[]; readonly unavailableReason?: string }
  | { readonly kind: "workbench_update"; readonly operation?: "install" | "update" | "repair"; readonly targetVersion?: string; readonly unavailableReason?: string }
  | { readonly kind: "skill_import"; readonly unavailableReason?: string }
  | { readonly kind: "agent_import" }
  | { readonly kind: "product_update"; readonly unavailableReason?: string }
  | { readonly kind: "lifecycle"; readonly action: "stop" | "start" | "restart"; readonly unavailableReason?: string }
  | { readonly kind: "package_install"; readonly label: string; readonly license: string; readonly source: PackageSourceInputV1; readonly desiredState?: "enabled" | "disabled"; readonly unavailableReason?: string }
  | { readonly kind: "package_action"; readonly command: PackageCommand; readonly packageId: string; readonly revision: number; readonly label: string; readonly license?: string; readonly source?: { readonly kind: string; readonly locator: string }; readonly desiredState?: "enabled" | "disabled"; readonly unavailableReason?: string; /** Who holds it now, so the plan can say who will see it. */ readonly harnesses?: readonly PackageHarness[]; /** The harness the owner pressed. */ readonly target?: string; /** Every harness that keeps a copy after set_targets. */ readonly agentIds?: readonly string[]; /** Settling an edited copy so the Package can be removed, so the sheet offers the removal once it is done. */ readonly thenRemove?: true };
type PackageCommand = "install" | "update" | "enable" | "disable" | "recover" | "uninstall" | "set_targets" | "release_copy";

const envelope = (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): ProductControlEnvelope => ({ schema: "connect.control.v1", actionId, operation, input });
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
/* An approval that got no answer may have run, so its sheet never says that nothing changed. */
const LOST = "Connect stopped before it answered this change. Try again to see what it did.";
const BUSY = "herdr_update_in_progress";
/* A plan turned down, or one that ran out, can no longer run. */
const ENDED = ["owner_denied", "plan_expired", "invalid_or_expired_update_plan"];
const REPLAN = ["plan_expired", "generation_conflict", "invalid_confirmation", "invalid_or_expired_update_plan"];
const errorText = (error: unknown): string => error instanceof Error ? error.message : "Connect stopped before it finished and did not say why. Try again. If it happens again, restart Connect.";
type ResultDisposition = { readonly kind: "success" | "pending" | "failure"; readonly message?: string; readonly url?: string; readonly detail?: Record<string, unknown> };
const UNCHECKED: ResultDisposition = { kind: "failure", message: "Connect gave an answer it could not check. Refresh, then try again." };
const lifecycleDisposition = (answer: LifecycleAcceptedV1): ResultDisposition => {
  if (answer.status === "failed") return { kind: "failure", message: answer.terminal === "stopped" ? "Connect did not come back. Start Connect again. Your setup is safe." : "Connect is still running, but that did not finish. Try again." };
  switch (answer.terminal) {
    case "stopped": case "ready": case "settling": return { kind: "success" };
    default: { const unknown: never = answer.terminal; void unknown; return UNCHECKED; }
  }
};
const disposition = (result: unknown, packageChange = false): ResultDisposition => {
  const value = record(result);
  if (value?.schema === "LifecycleAcceptedV1") return lifecycleDisposition(result as LifecycleAcceptedV1);
  if (value === undefined || typeof value.status !== "string") return UNCHECKED;
  const status = value.status;
  if (["applied", "acquired", "updated", "detached", "settled", "opened", "completed", "revoked", "stopped", "scheduled", "focused", "started", "resumed", "fresh_start"].includes(status)) return { kind: "success" };
  if (status === "authorization_pending" && typeof value.authorizationUrl === "string") return { kind: "pending", url: value.authorizationUrl, message: "Finish signing in in your browser, then come back to Connect." };
  if (status === "vendor_acquisition_pending" && typeof value.vendorJourneyUrl === "string") return { kind: "pending", url: value.vendorJourneyUrl, message: typeof value.detection === "string" ? value.detection : "Finish the install in your browser, then come back to Connect." };
  if (status === "external_configuration_pending") return { kind: "pending", message: "Copy these details into the other app. Then open it once so it can find its tools.", detail: value };
  if (status === "pending") return { kind: "pending", message: typeof value.reason === "string" ? plain(value.reason) : "Connect is still finishing this change." };
  if (status === "rolled_back") return { kind: "failure", message: rolledBack(typeof value.reason === "string" ? value.reason : undefined, record(value.canaryStop)) };
  const reason = typeof value.reason === "string" ? value.reason : status;
  const detail = typeof value.detail === "string" ? value.detail : undefined;
  /* An apply failure that says its own cause and fix stands alone; the general words would give a second, wrong fix.
     One that does not say may have changed part of it, so it never claims nothing changed: the page shows what Connect now holds. */
  if (reason === "apply_failed") return { kind: "failure", message: detail ?? (packageChange
    ? "Connect could not finish the change and did not say why. Part of it may have changed. Close this: the page now shows what each harness holds and the one step that makes it whole."
    : "Connect could not finish the change and did not say why. Part of it may have changed: the page now shows what each harness holds. Try again. If it fails again, restart Connect first.") };
  /* A plan that ran out, one made before another change, or one Connect no longer holds after a restart, changed nothing and is made again from what is there now. Its own detail says what changed. */
  if (REPLAN.includes(reason)) return { kind: "failure", message: detail ?? (packageChange && reason === "generation_conflict" ? "This Package changed since you opened this. Review it again." : plain(reason)) };
  /* Another pane change was running, so this one waits, still open, and its own words say so. */
  if (reason === BUSY) return { kind: "failure", message: detail ?? plain(reason) };
  /* A refusal that names its own cause and fix says what happened and what to do; the code's general words would not. */
  if (typeof value.cause === "string" && typeof value.fix === "string") return { kind: "failure", message: `${value.cause} ${value.fix}` };
  const said = plain(reason);
  return { kind: "failure", message: `${said} ${detail ?? (/nothing changed|changed nothing/i.test(said) ? "" : "Nothing changed.")}`.trim() };
};
const plannedOf = (pending: Pending): Planned => {
  const value = record(pending.plan);
  const lines = record(value?.changeSummary)?.redactedChanges;
  const expiresAt = typeof value?.expiresAt === "string" ? Date.parse(value.expiresAt) : Number.NaN;
  return { ...pending, changes: Array.isArray(lines) ? lines.filter((line): line is string => typeof line === "string") : [], expiresAtMs: Number.isFinite(expiresAt) ? expiresAt : 0 };
};
const authorityOf = (intent: ProductIntent): AuthorityId => "authorityId" in intent ? intent.authorityId ?? "local" : "local";
const safeRuleId = (value: string): string => `access-${value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 110)}`;
const targetKey = (target: AccessTarget): string => `${target.authorityId}:${target.connectionId}`;
const packageSourceInput = (source: { readonly kind: string; readonly locator: string }): PackageSourceInputV1 | undefined => {
  if (source.kind === "local_directory") return { kind: "local_directory", rootPath: source.locator.replace(/^file:\/\//, ""), locator: source.locator };
  if (source.kind === "claude_plugin_directory") return { kind: "claude_plugin_directory", rootPath: source.locator.replace(/^file:\/\//, ""), locator: source.locator };
  if (source.kind === "codex_plugin_directory") return { kind: "codex_plugin_directory", rootPath: source.locator.replace(/^file:\/\//, ""), locator: source.locator };
  if (source.kind === "external_descriptor") return { kind: "external_descriptor", descriptorPath: source.locator.replace(/^file:\/\//, "") };
  if (source.kind === "generated_descriptor") {
    const capabilityId = source.locator.split("/").at(-1);
    return capabilityId ? { kind: "generated_descriptor", capabilityId } : undefined;
  }
  return undefined;
};
const accessCommand = (access: AccessControl, selected: Readonly<Record<string, boolean>>, limits: Readonly<Record<string, Limit>>) => {
  const editableTargets = access.targets.filter((target) => target.disabledReason === undefined);
  const connectionIds = [...new Set(editableTargets.map((target) => target.connectionId))];
  const authorities = [...new Set(editableTargets.map((target) => target.authorityId))];
  const retained = access.toolkit.rules.filter((rule) => rule.selector.connectionId === undefined || !connectionIds.includes(rule.selector.connectionId) || rule.selector.authorityId !== undefined && !authorities.includes(rule.selector.authorityId));
  const generated = [...new Map(editableTargets.map((target) => [targetKey(target), target] as const)).values()].flatMap((target) => {
    const key = targetKey(target);
    const limit = limits[key] ?? target.limit;
    return target.actions.map((action, position) => ({
      ruleId: safeRuleId(`${target.authorityId}-${target.connectionId}-${action.operationKey}-${position}`),
      position: access.toolkit.rules.length + position,
      selector: { schema: "ToolkitSelectorV1" as const, authorityId: target.authorityId, connectionId: target.connectionId, resourceKind: "tool" as const, operationKey: { kind: "exact" as const, value: action.operationKey } },
      action: selected[key] === false ? "block" as const : policyFor(limit, action),
    }));
  });
  return { kind: "update" as const, toolkitId: access.toolkit.toolkitId, generation: access.toolkit.generation, slug: access.toolkit.slug, label: access.toolkit.label, defaultAction: access.toolkit.defaultAction, capabilities: access.toolkit.capabilities, rules: [...retained, ...generated] };
};

/* Turning off a Package that is already off only takes out the copies it left, so it is named for that, the same words as the deed that opens it. */
const takesOut = (intent: ProductIntent): boolean => intent.kind === "package_action" && intent.command === "disable" && intent.desiredState === "disabled";
const intentTitle = (intent: ProductIntent): string => {
  switch (intent.kind) {
    case "add_model": return intent.provider ? `Add ${intent.provider}` : "Add a model provider";
    case "add_tool_source": return "Add a connection";
    case "reauthorize": return `Sign in to ${intent.label} again`;
    case "edit_connection": return `Change ${intent.label}`;
    case "finish_sign_in": return `Finish adding ${intent.label}`;
    case "disconnect": return `Remove ${intent.label}`;
    case "agent_action": return intent.newPass ? `New pass for ${intent.label}` : `${intent.command === "detach" ? "Detach" : intent.command === "update" ? "Update" : intent.command === "repair" ? "Repair" : intent.command === "attach_model" ? "Attach models to" : "Attach"} ${intent.label}`;
    case "access_change": return `${intent.access.ownerLabel} · ${intent.access.kind === "agent" ? "Tool access" : "Harness access"}`;
    case "resume_approval": return "Approval";
    case "workbench_open": return intent.label ? `Open ${intent.label}` : "Open in the Harness Orchestration Pane";
    case "workspace": return intent.view === "all" ? "All workspaces" : intent.view === "new" ? "New workspace" : "Open a workspace";
    case "workbench_update": return intent.operation === "install" ? "Install the Harness Orchestration Pane" : intent.operation === "repair" ? "Repair the Harness Orchestration Pane" : "Update the Harness Orchestration Pane";
    case "skill_import": return "Add a skill";
    case "agent_import": return "Import from your harnesses";
    case "product_update": return "Updates";
    case "lifecycle": return `${intent.action.charAt(0).toUpperCase()}${intent.action.slice(1)} Connect`;
    case "package_install": return `Install ${intent.label}`;
    case "package_action": return intent.command === "set_targets" || intent.command === "release_copy" ? targetsTitle(intent) : takesOut(intent) ? `Take ${intent.label} out` : `${intent.command.charAt(0).toUpperCase()}${intent.command.slice(1)} ${intent.label}`;
  }
};

/* The button says the thing it does. A plan sign in is named for the service
   people know, not the provider record behind it. */
const BRAND: Record<keyof typeof OAUTH_SUBSCRIPTIONS, string> = { claude_subscription: "Claude", codex_subscription: "ChatGPT", xai_grok: "Grok", kimi_code: "Kimi Code" };
const actLabel = (intent: ProductIntent, plan: keyof typeof OAUTH_SUBSCRIPTIONS | undefined): string => {
  switch (intent.kind) {
    case "add_model": return plan ? `Sign in with ${BRAND[plan]}` : "Connect";
    case "add_tool_source": return "Connect";
    case "reauthorize": return "Sign in again";
    case "access_change": case "edit_connection": return "Save";
    case "resume_approval": return "Allow once";
    case "workbench_open": return "Open";
    case "skill_import": return "Choose folder";
    /* The title already names which sign in, so the button stays short. */
    case "disconnect": return intent.keeps ? "Remove this sign in" : intentTitle(intent);
    default: return intentTitle(intent);
  }
};

/* What the button says between the press and the answer, so a commit that
   takes a few seconds reads as work and not as a press that did nothing. */
/* The kind an address reads as: a spec file is OpenAPI, an /mcp or /sse path is MCP, GraphQL and Google Discovery by their paths, anything else a website. */
const kindOf = (address: string): ToolProtocolV1 => /googleapis\.com\/discovery|\$discovery/i.test(address) ? "discovery" : /\.(json|ya?ml)([?#]|$)|openapi|swagger/i.test(address) ? "openapi" : /\/(mcp|sse)(\/|[?#]|$)/i.test(address) ? "mcp" : /graphql/i.test(address) ? "graphql" : "website";
const AGENT_WORKING = { attach: "Attaching…", attach_model: "Attaching…", detach: "Detaching…", update: "Updating…", repair: "Repairing…", new_pass: "Making a new pass…" } as const;
/* An attach or repair ends with a test through the harness that can take a
   minute, so the sheet says what it waits on while the button spins. */
const AGENT_TESTING: Partial<Record<keyof typeof AGENT_WORKING, string>> = {
  attach: "Connect is adding its settings, then testing that the harness reaches your models and tools. This can take up to a minute.",
  attach_model: "Connect is adding its settings, then testing that the harness reaches your models. This can take up to a minute.",
  repair: "Connect is putting its settings back, then testing that the harness still reaches them. This can take up to a minute.",
  new_pass: "Connect is making a new pass, then testing that the harness reaches Connect with it. This can take up to a minute.",
};
/* A new pass runs as a repair, but it says what it does in its own words. */
const agentStep = (intent: { readonly command: keyof typeof AGENT_WORKING; readonly newPass?: true }): keyof typeof AGENT_WORKING => intent.newPass ? "new_pass" : intent.command;
/* A change pressed on a row keeps one toast while it runs in place. */
const inPlaceId = (intent: ProductIntent): string => `in-place-${intent.kind === "agent_action" ? intent.agentId : intent.kind === "add_tool_source" ? intent.source ?? intent.label : intent.kind}`;
const workingLabel = (intent: ProductIntent): string => {
  switch (intent.kind) {
    case "agent_action": return AGENT_WORKING[agentStep(intent)];
    case "add_model": case "add_tool_source": return "Connecting…";
    case "reauthorize": return "Opening your browser…";
    case "disconnect": return "Removing…";
    case "access_change": case "edit_connection": return "Saving…";
    case "resume_approval": return "Allowing…";
    case "workbench_open": return "Opening…";
    case "workbench_update": return intent.operation === "install" ? "Installing…" : intent.operation === "repair" ? "Repairing…" : "Updating…";
    case "lifecycle": return { stop: "Stopping…", start: "Starting…", restart: "Restarting…" }[intent.action];
    case "package_install": return "Installing…";
    case "package_action": return takesOut(intent) ? "Taking it out…" : { install: "Installing…", update: "Updating…", enable: "Turning on…", disable: "Turning off…", recover: "Recovering…", uninstall: "Uninstalling…", set_targets: "Changing…", release_copy: "Letting go…" }[intent.command];
    default: return "Working…";
  }
};

/* Giving an agent more reach is the one access change worth a second look,
   so it is said back in plain words before it is saved. Narrowing access is not. */
const RANK: Record<Limit, number> = { read: 0, ask: 1, write: 2 };
const raisedAccess = (access: AccessControl, selected: Readonly<Record<string, boolean>>, limits: Readonly<Record<string, Limit>>): string[] => [...new Set(access.targets.filter((target) => target.disabledReason === undefined).flatMap((target) => {
  const key = targetKey(target);
  const on = selected[key] ?? target.selected;
  const limit = limits[key] ?? target.limit;
  if (!on || (target.selected && RANK[limit] <= RANK[target.limit])) return [];
  const [who, what] = access.kind === "agent" ? [access.ownerLabel, target.label] : [target.label, access.ownerLabel];
  return [limit === "read" ? `${who} can read ${what}.` : limit === "ask" ? `${who} can make changes in ${what} after you approve each one.` : `${who} can make changes in ${what} without asking.`];
}))];

const PACKAGE_SAY: Record<Exclude<PackageCommand, "set_targets" | "release_copy">, (label: string) => string> = {
  install: (label) => `Connect installs ${label} on this Mac. Your harnesses can use it once it is on.`,
  update: (label) => `Connect updates ${label} to its newest version.`,
  enable: (label) => `Your harnesses can use ${label} again.`,
  disable: (label) => `Your harnesses stop using ${label}. It stays installed, so you can turn it on again.`,
  recover: (label) => `A change to ${label} stopped part way. Choose whether Connect finishes it or puts it back as it was.`,
  uninstall: (label) => `Connect removes ${label} from this Mac. Your harnesses can no longer use it.`,
};
/* Turning a Skill on or off, or choosing which harnesses have it, changes who sees it, so the sheet shows who and where before the owner confirms. */
/* A disable that let go of the edited copies and then stopped is finished by the same disable, or by Recover when the change was left part way. */
const afterRelease = (intent: Extract<ProductIntent, { kind: "package_action" }>, lifecycle: string | undefined): { readonly label: string; readonly intent: ProductIntent } => {
  const next = lifecycle === "recovery_required" ? { ...intent, command: "recover" as const, desiredState: undefined } : { ...intent };
  return { label: lifecycle === "recovery_required" ? intentTitle(next) : `${intentTitle(next)} again`, intent: next };
};
const readersChange = (intent: ProductIntent): intent is Extract<ProductIntent, { kind: "package_action" }> => intent.kind === "package_action" && (intent.command === "enable" || intent.command === "disable" || intent.command === "set_targets" || intent.command === "release_copy");

/* The change an approval with no answer belongs to, so the sheet opened again sends that approval, not a new plan. A recovery is left out: its choice is not in the plan, and a sheet opened again could send another one. */
const subjectOf = (intent: ProductIntent): string | undefined => {
  switch (intent.kind) {
    case "agent_action": return `agent:${intent.agentId}:${intent.command}`;
    case "package_action": return intent.command === "recover" ? undefined : `package:${intent.packageId}:${intent.command}:${intent.agentIds?.join(",") ?? intent.target ?? ""}`;
    case "workbench_update": return `workbench:${intent.operation}`;
    case "disconnect": case "reauthorize": return `${intent.kind}:${intent.connectionId}`;
    default: return undefined;
  }
};
const waitingOf = (intent: ProductIntent): SignInWaiting | null => intent.kind === "finish_sign_in" ? { actionId: "connections.add", planId: intent.planId, planDigest: intent.planDigest, label: intent.label, connectionId: intent.connectionId } : null;

/** A focused owner-plan sheet. It never chooses a mutation on the user's behalf. */
export function Ceremony({ intent, transport, connections, account, heldCalls, keychain, refresh, onClose, onSwitch }: { intent: ProductIntent; transport: ControlTransport; connections?: ConnectionSnapshotV1 | undefined; /** Whether the owner has an Enclavis account to keep things on. */ account?: boolean; /** Calls waiting out their hold before sending. */ heldCalls?: readonly string[] | undefined; keychain?: KeychainSaid | undefined; refresh: () => Promise<void>; onClose: () => void; onSwitch?: (intent: ProductIntent) => void }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [raised, setRaised] = useState<string[] | null>(null);
  const [going, setGoing] = useState(false);
  const [waiting, setWaiting] = useState<SignInWaiting | null>(() => waitingOf(intent));
  const [message, setMessage] = useState<string | null>(null);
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
  useEffect(() => setOwn(savedApp ? { saved: savedApp, clientId: savedApp, clientSecret: "" } : null), [intent, savedApp]);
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

  useEffect(() => {
    setQuiet((intent.kind === "agent_action" || intent.kind === "add_tool_source") && intent.inPlace === true && !intent.unavailableReason); tried.current = false;
    setPending(null); setRaised(null); setWaiting(waitingOf(intent)); setMessage(null); setContinuation(null); setBusy(false); setAuthorityId(authorityOf(intent)); setInTerminal(false); setDone(null); setReplan(false); setSpent(false); setRecovery("complete_original_generation");
    setProvider(intent.kind === "add_model" ? intent.provider ?? "" : "");
    setEndpoint(intent.kind === "add_model" ? intent.endpoint ?? "" : "");
    setLabel("label" in intent ? intent.label ?? "" : "");
    setProtocol(intent.kind === "add_tool_source" ? intent.protocol ?? (intent.source ? kindOf(intent.source) : "mcp") : "mcp");
    kindSet.current = intent.kind === "add_tool_source" && intent.protocol !== undefined;
    setSource(intent.kind === "add_tool_source" ? intent.source ?? "" : intent.kind === "edit_connection" ? intent.address : "");
    setAgentId(intent.kind === "workbench_open" ? intent.agentId ?? "" : "");
    if (intent.kind === "access_change") {
      const selected = Object.fromEntries(intent.access.targets.map((target) => [targetKey(target), target.selected]));
      const limits = Object.fromEntries(intent.access.targets.map((target) => [targetKey(target), target.limit]));
      const unique = [...new Set(intent.access.targets.filter((target) => target.selected).map((target) => target.limit))];
      setAccessSelected(selected);
      setAccessLimits(limits);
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
    setBusy(true); setMessage(null);
    try { return await transport.action(envelope(actionId, operation, input)); }
    catch (error) { setMessage(operation === "commit" && input.decision === "approve" && mayHaveRun(error) ? LOST : errorText(error)); await refresh(); return undefined; }
    finally { setBusy(false); }
  };
  const settle = async (result: unknown, cancelled = false): Promise<void> => {
    if (result === undefined) return;
    if (cancelled) { await close(); return; }
    const outcome = disposition(result, intent.kind === "package_action");
    const held = confirmed.current;
    confirmed.current = null;
    /* A harness change that did not finish says why in its answer only, so the harness page keeps those words beside Repair until a change settles. */
    if (intent.kind === "agent_action" && intent.command !== "update") heardRepair(intent.agentId, outcome.kind === "success" ? undefined : record(result)?.reason === "apply_failed" && typeof record(result)?.detail === "string" ? String(record(result)?.detail) : undefined);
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
    if (outcome.url !== undefined) await transport.openAuthorization(outcome.url);
    setContinuation(outcome.detail ?? null);
    setMessage(outcome.message ?? "Connect is waiting for another step.");
  };
  const signIn = intent.kind === "add_model" && intent.signIn && way === "plan" ? OAUTH_SUBSCRIPTIONS[intent.signIn.profile] : undefined;
  /* A tool source over http may sign in machine to machine with a client ID and secret instead of a key. */
  const signsIn = intent.kind === "add_tool_source" && ["mcp", "openapi", "graphql"].includes(protocol);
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
    if (intent.kind === "add_tool_source") return { actionId: "connections.add_tool_source", label: "tool source", input: { kind: "add_tool_source", authorityId, protocol, source: source.trim(), ...(label.trim() ? { label: label.trim() } : {}), credential: machine ?? (secret ? credential : ownClientCredential(own) ?? { kind: "detect" }) } };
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
  }, [accessLimits, accessSelected, authorityId, endpoint, intent, label, machine, own, protocol, provider, secret, keyFile, signIn, source, way]);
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
      setOwn((held) => held ?? ownClientOf(value));
      setMessage(typeof value.cause === "string" && typeof value.fix === "string" ? `${value.cause} ${value.fix}` : intent.kind === "add_model" && value.reason === "invalid_command" ? "Connect cannot use that address. Type the full address, such as https://api.example.com/v1." : typeof value.reason === "string" ? planRefusal(value.reason, typeof value.detail === "string" ? value.detail : undefined, value.schema === "PackagePlanV1") : "Connect sent back a plan it could not use, so nothing changed. Try again. If it happens again, restart Connect.");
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
    const result = await run(pending.actionId, "commit", { planId: pending.planId, planDigest: pending.planDigest, decision, ...(recovering && decision === "approve" ? { recoveryChoice: recovery } : {}) });
    if (decision === "approve" && subject !== undefined) awaitAnswer(subject, result === undefined ? pending : undefined);
    /* Closing the sheet turns a waiting plan down. */
    if (decision === "approve" && record(result)?.reason === BUSY) { waited.current = pending; shown.current = pending; }
    setPending(null); setSecret("");
    await refresh();
    // A plan sign in keeps its plan, so Connect can finish it once the browser is done.
    const value = record(result);
    if (decision === "approve" && value?.status === "authorization_pending" && typeof value.authorizationUrl === "string" && (pending.actionId === "connections.add" || pending.actionId === "connections.add_tool_source" || pending.actionId === "connections.reauthorize")) {
      await transport.openAuthorization(value.authorizationUrl);
      setWaiting({ actionId: pending.actionId, planId: pending.planId, planDigest: pending.planDigest, label: label.trim() || (typeof record(record(pending.plan)?.command)?.label === "string" ? String(record(record(pending.plan)?.command)?.label) : pending.label), ...(intent.kind === "reauthorize" ? { connectionId: intent.connectionId } : {}) });
      return;
    }
    if (decision === "approve" && intent.kind === "access_change" && disposition(result).kind === "success") {
      for (const target of intent.access.targets) {
        const agentId = intent.access.kind === "agent" ? intent.access.ownerId : target.agentId;
        const picked = agentId === undefined ? undefined : scopeDraft[scopeKey(agentId, target.connectionId)];
        if (agentId !== undefined && picked !== undefined) await holds?.setToolScope(agentId, target.connectionId, picked.kind, picked.names, picked.always);
      }
    }
    await settle(result, decision === "deny");
  };
  const direct = async (decision?: Decision, remember?: true | "session") => {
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
    if (intent.kind === "workbench_open" || intent.kind === "lifecycle") return direct();
    if (intent.kind === "skill_import") return prepareSkill();
    if (intent.kind === "resume_approval") return direct("approve");
    if (intent.kind === "access_change" && raised === null) {
      const lines = raisedAccess(intent.access, accessSelected, accessLimits);
      if (lines.length) { setRaised(lines); return; }
    }
    return go();
  };
  const leave = () => { if (!running()) void close(); };
  useEffect(() => {
    if (!quiet) return;
    /* A service that needs a key, a sign in or a choice opens its sheet; one that needs none just connects. */
    if (message !== null || waiting !== null || blocked || unlisted || lostLines.length) { toast.dismiss(inPlaceId(intent)); setQuiet(false); return; }
    if (intent.kind === "add_tool_source") { if (!tried.current) { tried.current = true; toast(workingLabel(intent), { id: inPlaceId(intent) }); once(go); } return; }
    if (intent.kind !== "agent_action") return;
    if (done !== null) { toast(`${intent.label} is attached`, { id: inPlaceId(intent), description: [done.say, ...done.lines].join(" ") }); void close(); return; }
    if (planned !== null && !going) { toast(AGENT_WORKING[intent.command], { id: inPlaceId(intent) }); once(go); }
  }, [quiet, planned, message, done, waiting, blocked]);
  const submit = (event: FormEvent) => { event.preventDefault(); if (!busy && !going && valid && !blocked && !spent) once(primary); };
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
  /* A key goes only to the address it was added with; each protocol refuses to send it anywhere else. */
  const keyHost = hostOfAddress((intent.kind === "add_model" ? endpoint : source).trim()) || undefined;
  const keyBox = <Box id="cer-key" label={intent.kind === "add_model" && intent.needsKey ? "API key" : intent.kind === "edit_connection" ? "New API key (optional)" : "API key (optional)"} note={keyHost ? `Saved in your Mac keychain and sent only to ${keyHost}. Harnesses never see it.` : "Saved in your Mac keychain. Harnesses never see it."}><input id="cer-key" value={secret} onChange={(event) => setSecret(event.target.value)} type="password" autoComplete="off" /></Box>;
  const moreRow = <button type="button" className="a-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Fewer options" : "More options"}</button>;
  const wayRow = signsIn ? <div className="field"><label id="cer-sign">How to connect</label><div className="seg" role="group" aria-labelledby="cer-sign">{([["key", "API key"], ["client", "Client ID and secret"]] as const).map(([key, word]) => <button key={key} type="button" aria-pressed={way === key} onClick={() => setWay(key)}>{word}</button>)}</div></div> : null;
  const credentialBox = <>{wayRow}{signsIn && way === "client" ? <ClientCredentialsFields draft={client} onDraft={setClient} /> : keyBox}</>;
  const keyFirst = listed ? <>{credentialBox}{moreRow}</> : null;

  if (quiet) return null;
  if (intent.kind === "product_update" && !intent.unavailableReason) return <Sheet label={intentTitle(intent)} onClose={close}><ProductUpdate transport={transport} onDone={close} /></Sheet>;
  if (waiting) return <Sheet label={intentTitle(intent)} onClose={close}><SignInWait title={intentTitle(intent)} waiting={waiting} connections={connections} transport={transport} refresh={refresh} onDone={close} onPlanAgain={() => { setWaiting(null); return go(); }} onBack={own ? () => { setWaiting(null); setOwn({ ...own, clientSecret: "" }); } : undefined} /></Sheet>;
  if (intent.kind === "workspace") return <Sheet label={intentTitle(intent)} onClose={close}><Workspaces intent={intent} transport={transport} onSwitch={onSwitch} onDone={close} /></Sheet>;
  if (intent.kind === "agent_import") return <Sheet label={intentTitle(intent)} onClose={close}><AgentImport transport={transport} refresh={refresh} onDone={close} /></Sheet>;
  return <Sheet label={intentTitle(intent)} onClose={leave}>
    <div className="panel" aria-label={intentTitle(intent)}>
      <div className="body-top"><h3>{pending ? `Add ${pending.label}` : raised ? "Give more access" : intentTitle(intent)}</h3></div>
      {message ? warn(message) : null}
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
        {say("After you save:")}
        <ul className="lines">{raised.map((line) => <li key={line}>{line}</li>)}</ul>
        <div className="note-acts"><button className="cta" type="button" aria-busy={working} disabled={busy || going || working} onClick={() => once(go)}>{pressed("Give access")}</button><button className="pill" type="button" disabled={busy || going || working} onClick={() => setRaised(null)}>Back</button></div>
      </section> : <form className="scroll" onSubmit={submit}>
        {keychainSay ? <WarnNote role="status"><strong>{keychainSay.what}</strong> {keychainSay.todo}<span className="unavailable-code">{keychainSay.code}</span></WarnNote> : null}
        {blocked ? null : intent.kind === "add_model" ? intent.unavailableReason ? warn(intent.unavailableReason) : <>
          {intent.signIn || intent.serviceAccount ? <div className="field"><label id="cer-way">How to connect</label><div className="seg" role="group" aria-labelledby="cer-way">{(intent.signIn ? [["plan", `Sign in with ${intent.signIn.plan}`], ["key", "API key"]] as const : [["key", "API key"], ["account", "Service account key"]] as const).map(([key, word]) => <button key={key} type="button" aria-pressed={way === key} onClick={() => { setWay(key); if (key === "key") requestAnimationFrame(() => document.getElementById("cer-key")?.focus()); }}>{word}</button>)}</div></div> : null}
          {way === "account" ? <ServiceAccountFields draft={keyFile} onDraft={setKeyFile} /> : signIn ? say(`Connect opens ${signIn.grant === "device_code" ? `the ${intent.signIn?.plan ?? "provider's"} sign in page` : new URL(signIn.authorizationEndpoint).host} in your browser. Sign in there, then come back here. The sign in stays on this Mac.`) : <>
            {keyFirst}
            {unfolded ? <>
              <Box id="cer-provider" label="Provider"><input id="cer-provider" value={provider} onChange={(event) => setProvider(event.target.value)} placeholder="For example, OpenAI" autoComplete="off" /></Box>
              <Box id="cer-endpoint" label="Address"><input id="cer-endpoint" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder="https://api.example.com/v1" autoComplete="url" spellCheck={false} /></Box>
            </> : null}
          </>}
          {signIn || way === "account" ? moreRow : null}
          {(signIn || way === "account" ? more : unfolded) ? <Box id="cer-label" label="Name (optional)"><input id="cer-label" value={label} onChange={(event) => setLabel(event.target.value)} autoComplete="off" /></Box> : null}
        </> : intent.kind === "add_tool_source" ? <>
          {intent.unavailableReason ? warn(intent.unavailableReason) : <>
            {own ? <OwnClientStep own={own} onOwn={setOwn} open={(address) => void transport.openAuthorization(address).catch((error: unknown) => setMessage(errorText(error)))} /> : keyFirst}
            {unfolded ? <>
              <Box id="cer-source" label="Address"><input id="cer-source" value={source} onChange={(event) => { setSource(event.target.value); setOwn(null); if (!kindSet.current) setProtocol(kindOf(event.target.value)); }} placeholder="https://example.com/mcp" autoComplete="url" spellCheck={false} /></Box>
              {select("cer-kind", "Kind", protocol, (value) => { kindSet.current = true; setProtocol(value as ToolProtocolV1); }, [["mcp", "MCP server"], ["openapi", "OpenAPI"], ["graphql", "GraphQL"], ["discovery", "Google Discovery"], ["website", "Website"], ["custom", "Custom"]])}
            </> : null}
            {elsewhere(source, intent.domain)}
            {unfolded ? <Box id="cer-label" label="Name (optional)"><input id="cer-label" value={label} onChange={(event) => setLabel(event.target.value)} autoComplete="off" /></Box> : null}
          </>}
        </> : intent.kind === "edit_connection" && intent.environment ? <>
          {say("Put one NAME=value on each line. They replace the saved ones.")}
          <Box id="cer-env" label="Environment variables"><textarea id="cer-env" value={secret} onChange={(event) => setSecret(event.target.value)} placeholder="NAME=value" autoComplete="off" spellCheck={false} /></Box>
        </> : intent.kind === "edit_connection" ? <>
          {say("Connect checks the new details answer before it saves them. Calls and rules stay.")}
          <Box id="cer-source" label="Address"><input id="cer-source" value={source} onChange={(event) => setSource(event.target.value)} autoComplete="url" spellCheck={false} /></Box>
          {intent.clientCredentials ? <ClientCredentialsFields draft={client} onDraft={setClient} replacing={savedClient !== undefined} /> : intent.keyed ? keyBox : null}
        </> : intent.kind === "reauthorize" ? <>{say("Connect opens your browser so you can sign in to this service again.")}{own ? <OwnClientStep own={own} onOwn={setOwn} /> : null}</>
          : intent.kind === "disconnect" ? say(intent.browser ? "Harnesses stop using Browser. Chrome removes the Browse extension at its next start." : intent.keeps ? `Connect forgets this sign in. ${intent.keeps} You can add it again later.` : `Harnesses stop using ${intent.label}, and Connect forgets its key or sign in. You can add it again later.`)
          : intent.kind === "agent_action" ? <>{working && AGENT_TESTING[agentStep(intent)] ? <p className="ask" role="status">{AGENT_TESTING[agentStep(intent)]}</p> : intent.newPass && !intent.unavailableReason ? null : note(intent.unavailableReason,intent.command === "attach_model" ? "Connect gives this harness your models now. You can add tools after you add a connection." : intent.command === "detach" ? "Connect takes its settings out of this harness. The harness stays on your Mac." : intent.command === "update" ? "Connect updates its settings in this harness." : intent.command === "repair" ? intent.repairWhy ?? "Connect puts its settings in this harness back the way it wrote them." : "Connect adds its settings to this harness so it can use your models and tools.")}
            {unlisted ? warn("Connect could not list what this change writes, so it cannot make it. Close this and try again.") : null}
            {changeLines}
            {skillLines.length ? <><p className="ask">Skills it gets:</p><ul className="lines">{skillLines.map((line) => <li key={line}>{line}</li>)}</ul></> : null}
            {lostLines.length ? <><p className="ask">Skills it loses:</p><ul className="lines">{lostLines.map((line) => <li key={line}>{line}</li>)}</ul></> : null}
          </>
          : intent.kind === "access_change" ? <>
            {say(`Choose which ${intent.access.kind === "agent" ? "connections this harness can use" : "harnesses can use this connection"}. Read only blocks changes. Ask first waits for your approval.`)}
            <ul className="rows access-pick">{intent.access.targets.map((target) => {
              const id = targetKey(target);
              const checked = accessSelected[id] ?? target.selected;
              return <li key={`${target.agentId ?? "connection"}-${id}`} className="row">
                <label><Checkbox checked={checked} disabled={target.disabledReason !== undefined} onCheckedChange={(next) => setAccessSelected((current) => ({ ...current, [id]: next === true }))} /><span>{target.label}</span></label>
                <span className="thing-meta">{target.disabledReason ?? (target.mixed ? "Mixed" : target.limit === "read" ? "Read only" : target.limit === "ask" ? "Ask first" : "Can make changes")}</span>
              </li>;
            })}</ul>
            {select("cer-limit", "What can the ticked ones do?", accessLimitChoice, (value) => {
              setAccessLimitChoice(value as Limit | "mixed");
              if (value !== "mixed") setAccessLimits((current) => Object.fromEntries(Object.keys(current).map((key) => [key, value as Limit])));
            }, [["mixed", "Keep each as it is"], ["read", "Read only"], ["ask", "Ask first before changes"], ["write", "Make changes"]])}
            <ToolScopeRows control={{ ...intent.access, targets: intent.access.targets.map((target) => ({ ...target, selected: accessSelected[targetKey(target)] ?? target.selected, limit: accessLimits[targetKey(target)] ?? target.limit })) }} draft={scopeDraft} onDraft={setScopeDraft} />
          </>
          : intent.kind === "resume_approval" ? intent.card ? <ApprovalCard card={intent.card} /> : say(intent.prompt)
          : intent.kind === "workbench_open" ? (intent.unavailableReason ? warn(intent.unavailableReason) : intent.candidates ? select("cer-agent", "Harness", agentId, setAgentId, [["", "Choose an attached harness"], ...intent.candidates.map((candidate) => [candidate.agentId, candidate.label] as const)]) : say("Connect asks you for a folder, then opens the harness there."))
          : intent.kind === "workbench_update" ? <>{note(intent.unavailableReason, intent.operation === "install" ? "The Harness Orchestration Pane lets your harnesses work side by side in one window. Connect installs it on this Mac." : intent.operation === "repair" ? "Connect repairs how OpenCode opens in the Harness Orchestration Pane." : `Connect updates the Harness Orchestration Pane${intent.targetVersion ? ` to version ${intent.targetVersion}` : ""}.`)}{changeLines}</>
          : intent.kind === "skill_import" ? note(intent.unavailableReason, "Choose a folder with a SKILL.md file in it. Connect checks it and names the skill before you add it.")
          : intent.kind === "lifecycle" ? note(intent.unavailableReason, intent.action === "stop" ? "Harnesses lose their Connect models and tools until you start it again. Work in progress may stop. Nothing is deleted." : intent.action === "restart" ? "Work in progress may stop. Nothing is deleted, and Connect comes back on its own." : "Connect starts again with everything you set up.")
          : intent.kind === "product_update" ? note(intent.unavailableReason, "Connect checks for a newer version.")
          : intent.kind === "finish_sign_in" ? null
          : intent.kind === "package_install" ? note(intent.unavailableReason, `Connect installs ${intent.label} on this Mac. Your harnesses can use it once it is on.`)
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
        {!blocked && ((intent.kind === "add_model" && !intent.unavailableReason && signIn === undefined) || (intent.kind === "add_tool_source" && !intent.unavailableReason)) ? <>
          {unfolded && account ? select("cer-where", "Keep it on", authorityId, (value) => setAuthorityId(value as AuthorityId), [["local", "This Mac"], ["enclavis", "Your Enclavis account"]]) : null}
          {listed || own ? null : credentialBox}
        </> : null}
        <div className="note-acts">
          {blocked ? <button className="cta" type="button" aria-busy={checking} disabled={checking} onClick={checkKeychain}>{checking ? <><span className="spin" aria-hidden="true" />Checking</> : "Try again"}</button> : null}
          {unlisted || blocked || spent || held ? null : <button className="cta" type="submit" data-first={signIn ? "" : undefined} aria-busy={working} disabled={busy || going || working || !valid}>{pressed(replan === "generation_conflict" && intent.kind === "agent_action" ? `${actLabel(intent, undefined)} again` : replan ? "Plan again" : refused ? "Try again" : actLabel(intent, signIn && intent.kind === "add_model" ? intent.signIn?.profile : undefined))}</button>}
          {intent.kind === "resume_approval" && intent.card?.remember ? <Menu>
            <MenuTrigger asChild><button className="pill" type="button" disabled={busy || working}>Always allow</button></MenuTrigger>
            <MenuContent align="start">
              <MenuItem onSelect={() => once(() => direct("approve", "session"))}>For this session</MenuItem>
              <MenuItem onSelect={() => once(() => direct("approve", true))}>Always</MenuItem>
            </MenuContent>
          </Menu> : null}
          {intent.kind === "resume_approval" ? <button className="pill" type="button" disabled={busy || working} onClick={() => once(() => direct("deny"))}>Deny</button> : null}
          {intent.kind === "resume_approval" ? <button className="pill" type="button" onClick={() => { const access = intent.card?.access; leave(); if (access) openScope(access.agentId, access.connection, intent.card?.harness); else openTrust(); }}>Edit permissions</button> : null}
          {/* An approval has three answers. Closing it is not one, so the way out shows only once Connect says why an answer did not land. */}
          {intent.kind === "resume_approval" && message === null ? null : <button className="pill" type="button" disabled={busy || going || working} onClick={leave}>{unlisted || blocked || spent || intent.kind === "resume_approval" ? "Close" : "Cancel"}</button>}
        </div>
      </form>}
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
