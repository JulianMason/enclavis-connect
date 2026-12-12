/* A change the owner can ask of ProductControl, and the words the sheet uses for it. */
import type { ApprovalCardV1, HarnessQuestionV1, PackageSourceInputV1, ToolProtocolV1 } from "../../../../packages/connect/src/contracts/types";
import type { OAUTH_SUBSCRIPTIONS } from "../../../../packages/connect/src/contracts/oauth-subscriptions";

import type { AccessControl, PackageHarness, Thing } from "../data/types";
import type { SavedClient } from "./ClientCredentials";
import type { SignInWaiting } from "./SignInWait";
import { targetsTitle } from "./skill-readers";
import { THIS_MAC } from "../data/platform";

export type AuthorityId = "local" | "enclavis";
export type Decision = "approve" | "deny";
export type Pending = { readonly label: string; readonly actionId: string; readonly planId: string; readonly planDigest: string; readonly plan: unknown };
/** A prepared plan with the lines it will write, shown before it is confirmed. */
export type Planned = Pending & { readonly changes: readonly string[]; readonly expiresAtMs: number };

/** A harness a workspace can name: whether it is attached, why it cannot open in a pane if it cannot, and how to attach it. */
export type WorkspaceHarness = { readonly agentId: string; readonly label: string; readonly thing: Thing; readonly attached: boolean; readonly needsRepair?: true; readonly refusal?: { readonly cause: string; readonly fix: string }; readonly attach: ProductIntent };

/** The only four connection changes the recovered web journeys can ask of ProductControl. */
export type ProductIntent =
  | { readonly kind: "add_model"; readonly provider?: string; readonly endpoint?: string; readonly label?: string; readonly authorityId?: AuthorityId; readonly wireProfile?: "anthropic_api" | "gemini_api"; readonly signIn?: { readonly profile: keyof typeof OAUTH_SUBSCRIPTIONS; readonly plan: string }; readonly needsKey?: true; /** The provider's own page that hands out a key. */ readonly keyUrl?: string; /** Google Vertex AI also takes a service account key. */ readonly serviceAccount?: true; readonly unavailableReason?: string }
  | { readonly kind: "add_tool_source"; readonly protocol?: ToolProtocolV1; readonly source?: string; readonly domain?: string; readonly label?: string; /** The service's own page that hands out a key; a service with one needs it. */ readonly keyUrl?: string; readonly authorityId?: AuthorityId; readonly unavailableReason?: string; readonly inPlace?: true }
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
  | { readonly kind: "answer_question"; readonly question: HarnessQuestionV1 }
  | { readonly kind: "product_update"; readonly unavailableReason?: string }
  | { readonly kind: "lifecycle"; readonly action: "stop" | "start" | "restart"; readonly unavailableReason?: string }
  | { readonly kind: "package_install"; readonly label: string; readonly license: string; readonly source: PackageSourceInputV1; readonly desiredState?: "enabled" | "disabled"; readonly unavailableReason?: string }
  | { readonly kind: "package_action"; readonly command: PackageCommand; readonly packageId: string; readonly revision: number; readonly label: string; readonly license?: string; readonly source?: { readonly kind: string; readonly locator: string }; readonly desiredState?: "enabled" | "disabled"; readonly unavailableReason?: string; /** Who holds it now, so the plan can say who will see it. */ readonly harnesses?: readonly PackageHarness[]; /** The harness the owner pressed. */ readonly target?: string; /** Every harness that keeps a copy after set_targets. */ readonly agentIds?: readonly string[]; /** Settling an edited copy so the Package can be removed, so the sheet offers the removal once it is done. */ readonly thenRemove?: true };
type PackageCommand = "install" | "update" | "enable" | "disable" | "recover" | "uninstall" | "set_targets" | "release_copy";

export const authorityOf = (intent: ProductIntent): AuthorityId => "authorityId" in intent ? intent.authorityId ?? "local" : "local";
/* Turning off a Package that is already off only takes out the copies it left, so it is named for that, the same words as the deed that opens it. */
export const takesOut = (intent: ProductIntent): boolean => intent.kind === "package_action" && intent.command === "disable" && intent.desiredState === "disabled";
export const intentTitle = (intent: ProductIntent): string => {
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
    case "agent_import": return "Import from harnesses";
    case "answer_question": return `${intent.question.harness} asks you`;
    case "product_update": return "Updates";
    case "lifecycle": return `${intent.action.charAt(0).toUpperCase()}${intent.action.slice(1)} Connect`;
    case "package_install": return `Install ${intent.label}`;
    case "package_action": return intent.command === "set_targets" || intent.command === "release_copy" ? targetsTitle(intent) : takesOut(intent) ? `Take ${intent.label} out` : `${intent.command.charAt(0).toUpperCase()}${intent.command.slice(1)} ${intent.label}`;
  }
};

/* The button says the thing it does. A plan sign in is named for the service
   people know, not the provider record behind it. */
const BRAND: Record<keyof typeof OAUTH_SUBSCRIPTIONS, string> = { claude_subscription: "Claude", codex_subscription: "ChatGPT", xai_grok: "Grok", kimi_code: "Kimi Code", github_copilot: "GitHub Copilot", muse_code: "Muse Code", antigravity: "Antigravity" };
export const actLabel = (intent: ProductIntent, plan: keyof typeof OAUTH_SUBSCRIPTIONS | undefined): string => {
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
export const kindOf = (address: string): ToolProtocolV1 => /googleapis\.com\/discovery|\$discovery/i.test(address) ? "discovery" : /\.(json|ya?ml)([?#]|$)|openapi|swagger/i.test(address) ? "openapi" : /\/(mcp|sse)(\/|[?#]|$)/i.test(address) ? "mcp" : /graphql/i.test(address) ? "graphql" : "website";
export const AGENT_WORKING = { attach: "Attaching…", attach_model: "Attaching…", detach: "Detaching…", update: "Updating…", repair: "Repairing…", new_pass: "Making a new pass…" } as const;
/* An attach or repair ends with a test through the harness that can take a
   minute, so the sheet says what it waits on while the button spins. */
export const AGENT_TESTING: Partial<Record<keyof typeof AGENT_WORKING, string>> = {
  attach: "Connect is adding its settings, then testing that the harness reaches your models and tools. This can take up to a minute.",
  attach_model: "Connect is adding its settings, then testing that the harness reaches your models. This can take up to a minute.",
  repair: "Connect is putting its settings back, then testing that the harness still reaches them. This can take up to a minute.",
  new_pass: "Connect is making a new pass, then testing that the harness reaches Connect with it. This can take up to a minute.",
};
/* A new pass runs as a repair, but it says what it does in its own words. */
export const agentStep = (intent: { readonly command: keyof typeof AGENT_WORKING; readonly newPass?: true }): keyof typeof AGENT_WORKING => intent.newPass ? "new_pass" : intent.command;
/* A change pressed on a row keeps one toast while it runs in place. */
export const inPlaceId = (intent: ProductIntent): string => `in-place-${intent.kind === "agent_action" ? intent.agentId : intent.kind === "add_tool_source" ? intent.source ?? intent.label : intent.kind}`;
export const workingLabel = (intent: ProductIntent): string => {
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
export const PACKAGE_SAY: Record<Exclude<PackageCommand, "set_targets" | "release_copy">, (label: string) => string> = {
  install: (label) => `Connect installs ${label} on ${THIS_MAC}. Your harnesses can use it once it is on.`,
  update: (label) => `Connect updates ${label} to its newest version.`,
  enable: (label) => `Your harnesses can use ${label} again.`,
  disable: (label) => `Your harnesses stop using ${label}. It stays installed, so you can turn it on again.`,
  recover: (label) => `A change to ${label} stopped part way. Choose whether Connect finishes it or puts it back as it was.`,
  uninstall: (label) => `Connect removes ${label} from ${THIS_MAC}. Your harnesses can no longer use it.`,
};
/* Turning a Skill on or off, or choosing which harnesses have it, changes who sees it, so the sheet shows who and where before the owner confirms. */
/* A disable that let go of the edited copies and then stopped is finished by the same disable, or by Recover when the change was left part way. */
export const afterRelease = (intent: Extract<ProductIntent, { kind: "package_action" }>, lifecycle: string | undefined): { readonly label: string; readonly intent: ProductIntent } => {
  const next = lifecycle === "recovery_required" ? { ...intent, command: "recover" as const, desiredState: undefined } : { ...intent };
  return { label: lifecycle === "recovery_required" ? intentTitle(next) : `${intentTitle(next)} again`, intent: next };
};
export const readersChange = (intent: ProductIntent): intent is Extract<ProductIntent, { kind: "package_action" }> => intent.kind === "package_action" && (intent.command === "enable" || intent.command === "disable" || intent.command === "set_targets" || intent.command === "release_copy");

/* The change an approval with no answer belongs to, so the sheet opened again sends that approval, not a new plan. A recovery is left out: its choice is not in the plan, and a sheet opened again could send another one. */
export const subjectOf = (intent: ProductIntent): string | undefined => {
  switch (intent.kind) {
    case "agent_action": return `agent:${intent.agentId}:${intent.command}`;
    case "package_action": return intent.command === "recover" ? undefined : `package:${intent.packageId}:${intent.command}:${intent.agentIds?.join(",") ?? intent.target ?? ""}`;
    case "workbench_update": return `workbench:${intent.operation}`;
    case "disconnect": case "reauthorize": return `${intent.kind}:${intent.connectionId}`;
    default: return undefined;
  }
};
export const waitingOf = (intent: ProductIntent): SignInWaiting | null => intent.kind === "finish_sign_in" ? { actionId: "connections.add", planId: intent.planId, planDigest: intent.planDigest, label: intent.label, connectionId: intent.connectionId } : null;
