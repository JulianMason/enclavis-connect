import { createHash, randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ApprovalCardV1, HarnessQuestionItemV1, InvocationOutcomeV1 } from "../../contracts/types.js";
import type { BackgroundClock } from "../background-clock.js";
import { policyContext } from "../../catalogue/frozen-policy.js";
import { canonicalJson } from "../canonical-json.js";
import { approvalLifetimeMs, beginInvocation, claimInvocation, invocationMoved, refusePendingApprovals, replayInvocation, requestInvocationApproval, settleInvocation, stillRunning } from "../persistence/invocation-store.js";
import { noteAllowedBySetting, noteDeniedInHarness } from "../persistence/approval-rule-store.js";
import { isHeld } from "../persistence/connect-hold-store.js";
import { phoneRemoteOn } from "../persistence/phone-action-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { findRunner } from "../reach/runner-bridge.js";
import { HARNESS_ASKS, harnessAskAllowed, setTrust } from "../trust/trust-settings.js";
import { HARNESS_HOLD_MS } from "./approval-wait.js";
import { trustConnectHooks } from "./adapters/codex-hook-trust.js";
import { askHarnessQuestion } from "./harness-questions.js";
import { carrierState, codexHooksText, followClaudeHooks, followCodexHooks, refreshCodexHooks } from "./harness-hook-carriers.js";

/*
 * One deterministic gate for every harness's own tool calls: the shell, file, web and MCP calls a
 * harness makes itself. A carrier hook sends each call here before and after it runs; the gate
 * writes it to the one ledger, so Activity shows it. It decides only a harness's own ask: yes at
 * once when the owner's trust setting allows that kind of call, else held while the owner has
 * the phone remote on. Droid is the one harness Connect hosts, so every ask it makes waits for the
 * person in Connect, phone remote or not. No model is involved.
 */

export const HARNESS_TOOL_SCHEMA = "HarnessToolAddressV1";
const names: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", droid: "Droid" };
export const harnessHookIds = Object.keys(names);
/** The words invocation-store.ts keeps for the person's own Deny. */
const OWNER_DENIED = "the owner denied this invocation";

type Kind = "read" | "change" | "delete" | "shell" | "network" | "mcp";
const shells = new Set(["Bash", "bash", "shell", "exec_command", "local_shell", "unified_exec", "PowerShell", "Execute"]);
const changes = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "edit", "write", "patch", "apply_patch", "multiedit", "Create", "ApplyPatch"]);
const network = new Set(["WebFetch", "WebSearch", "webfetch", "websearch", "web_search", "FetchUrl"]);
// OpenCode 2.x names its own subagent, todo list and folder change subagent, todo and cd.
const openCodeOwn = new Set(["read", "grep", "glob", "list", "todoread", "todowrite", "task", "skill", "lsp", "codesearch", "question", "invalid", "subagent", "todo", "cd"]);
const verbs: Readonly<Record<Kind, readonly [string, string]>> = { read: ["Read", "read"], change: ["Change", "changed"], delete: ["Delete", "deleted"], shell: ["Run", "ran"], network: ["Fetch", "fetched"], mcp: ["Use", "used"] };

const wants: Readonly<Record<Kind, string>> = { read: "read files", change: "change a file", delete: "delete a file", shell: "run a shell command", network: "fetch from the web", mcp: "use a tool" };
/** What a held ask wants to do, for the phone: "run a shell command", "change a file". A shell call is a shell command, even one that deletes. */
export const askWants = (tool: string, kind: string): string => shells.has(tool) ? wants.shell : wants[kind as Kind] ?? wants.mcp;

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const said = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join(" ") : undefined;
/** A key or password a call carries never reaches the ledger or Activity. */
const redacted = (value: string): string => value
  .replace(/(bearer\s+)\S+/gi, "$1••••")
  .replace(/\b(sk-|ghp_|gho_|github_pat_|xox[abpr]-|AKIA)[A-Za-z0-9_-]+/g, "••••")
  .replace(/((?:password|passwd|token|secret|api[_-]?key)\s*[=:]\s*)\S+/gi, "$1••••");
const short = (value: string, most = 200): string => { const line = redacted(value.replace(/\s+/g, " ").trim()); return line.length > most ? `${line.slice(0, most - 1)}…` : line; };

const kindOf = (harness: string, tool: string, input: Record<string, unknown>): Kind => {
  if (shells.has(tool)) return /^\s*rm\s/.test(said(input.command) ?? said(input.cmd) ?? "") ? "delete" : "shell";
  if (changes.has(tool)) return /\*\*\* Delete File:/.test(said(input.command) ?? said(input.patch) ?? said(input.patchText) ?? said(input.input) ?? "") ? "delete" : "change";
  if (network.has(tool)) return "network";
  // Droid 1.32 and later names a tool server's tool server__tool.
  if (tool.startsWith("mcp__") || (harness === "opencode" && !openCodeOwn.has(tool)) || (harness === "droid" && tool.includes("__"))) return "mcp";
  return "read";
};
const previewOf = (tool: string, kind: Kind, input: Record<string, unknown>, cwd: string): string => {
  // Codex's ChatGPT apps reach a service through ChatGPT, not through Connect: mcp__codex_apps__gmail__search_emails is Gmail through ChatGPT.
  const app = /^mcp__codex_apps__([a-z0-9_]+?)__/.exec(tool)?.[1];
  if (app !== undefined) return short(`${app.split("_").filter(Boolean).map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ")} through ChatGPT`);
  const patch = said(input.command) ?? said(input.patch) ?? said(input.patchText) ?? said(input.input);
  const files = tool === "apply_patch" || tool === "patch" ? [...(patch ?? "").matchAll(/\*\*\* (?:Add|Update|Delete) File: (.+)/g)].map((match) => match[1]!.trim()) : [];
  const named = kind === "shell" || kind === "delete" && files.length === 0 ? said(input.command) ?? said(input.cmd)
    : files.length > 0 ? files.join(", ")
    : said(input.file_path) ?? said(input.filePath) ?? said(input.notebook_path) ?? said(input.path) ?? said(input.url) ?? said(input.query) ?? said(input.pattern) ?? said(record(Array.isArray(input.questions) ? input.questions[0] : undefined).question);
  // A file in the folder the harness works in is named from that folder, so Activity shows no home path.
  const inFolder = cwd.length > 0 && named?.startsWith(`${cwd}/`) ? named.slice(cwd.length + 1) : named;
  return short(inFolder ?? (kind === "mcp" ? tool.replace(/^mcp__/, "").replace(/__/g, " ") : tool));
};

/** The files a change or a delete names: one for an edit or a new file, each file of a patch, and the files the harness's own ask names. */
const pathsOf = (call: { readonly input: Record<string, unknown>; readonly askPaths?: readonly string[] }): string[] => {
  const patch = said(call.input.command) ?? said(call.input.patch) ?? said(call.input.patchText) ?? said(call.input.input) ?? "";
  const named = [said(call.input.file_path), said(call.input.filePath), said(call.input.notebook_path), said(call.input.path)].filter((path): path is string => path !== undefined);
  return [...named, ...[...patch.matchAll(/\*\*\* (?:Add|Update|Delete) File: (.+)/g)].map((match) => match[1]!.trim()), ...call.askPaths ?? []];
};
const inFolder = (cwd: string, path: string): boolean => { const step = relative(cwd, resolve(cwd, path)); return cwd.length > 0 && step !== ".." && !step.startsWith("../") && !isAbsolute(step); };
/** A change or a delete that names a file outside the folder the harness works in. A setting never answers it, and Always allow does not cover it. */
const outsideFolder = (kind: Kind, call: { readonly cwd: string; readonly input: Record<string, unknown>; readonly askPaths?: readonly string[] }): boolean =>
  call.cwd.length > 0 && (kind === "change" || kind === "delete") && pathsOf(call).some((path) => !inFolder(call.cwd, path));

interface HookEvent { readonly event: string; readonly session: string; readonly cwd: string; readonly tool: string; readonly input: Record<string, unknown>; readonly callId?: string; readonly response?: unknown; readonly error?: unknown; readonly reviewOnly: boolean; readonly askType?: string; readonly askPaths?: readonly string[] }
const eventOf = (raw: string): HookEvent | undefined => {
  let body: Record<string, unknown>;
  try { body = record(JSON.parse(raw) as unknown); } catch { return undefined; }
  // A call with no tool name Connect can read is kept, so a held chat can refuse it; elsewhere it is left alone.
  const event = said(body.hook_event_name); const tool = said(body.tool_name) ?? "";
  if (event === undefined) return undefined;
  return { event, session: said(body.session_id) ?? "none", cwd: said(body.cwd) ?? "", tool, input: record(body.tool_input), ...(said(body.tool_use_id) === undefined ? {} : { callId: said(body.tool_use_id)! }), response: body.tool_response, error: body.error, reviewOnly: body.review_only === true, ...(said(body.ask_type) === undefined ? {} : { askType: said(body.ask_type)! }), ...(Array.isArray(body.ask_paths) ? { askPaths: body.ask_paths.filter((path): path is string => typeof path === "string") } : {}) };
};

/** A call to Connect's own tool server is already in the ledger through Connect itself. */
const connectsOwn = (tool: string): boolean => /^(mcp__)?enclavis[-_]connect(__|_)/.test(tool);
/** The runner's own tool servers: its gateway, its cloud tools and its swarm tools. OpenCode names each with a hex mark. */
const runnersOwn = (tool: string): boolean => /^(mcp__)?(t3-code(-direct|-[0-9a-f]{16})?|(t3u-[0-9a-f]{8}-)?enclavis-(cloud|swarm))(__|_)/.test(tool);

const HELD_REFUSAL = "Connect does not let a teammate's ask use the owner's own tools.";
const real = (path: string): Promise<string> => realpath(path).catch(() => resolve(path));
/** A teammate's ask runs in the runner's scratch/held/<chat id>, and no other chat runs there. */
const heldChat = async (cwd: string): Promise<boolean> => {
  const baseDir = cwd.length === 0 ? undefined : (await findRunner())?.baseDir;
  return baseDir !== undefined && (await real(cwd)).startsWith(`${await real(join(baseDir, "scratch", "held"))}${sep}`);
};
/**
 * In a teammate's ask, only the runner's own tool servers answer, and a call with no tool name is refused. Shell, file
 * and web calls are not this rule's, nor OpenCode 2.x's execute program: OpenCode hands the hook each call inside it.
 */
const heldRefuses = async (harness: string, call: HookEvent): Promise<boolean> =>
  (call.tool === "" || kindOf(harness, call.tool, call.input) === "mcp" && !runnersOwn(call.tool) && !(harness === "opencode" && call.tool === "execute")) && await heldChat(call.cwd);
/** The refusal, with its ledger row on the call's before hook. */
const refuseHeld = (db: DatabaseSync, harness: string, call: HookEvent): string => {
  if (call.event === "PermissionRequest") return deny(call.event, HELD_REFUSAL);
  if (call.event !== "PreToolUse") return "";
  const { identity, name, preview, folder } = identityOf(db, harness, call, call.callId ?? randomBytes(8).toString("hex"));
  const at = new Date().toISOString();
  if (beginInvocation(db, identity, at).status === "accepted") {
    settleInvocation(db, { schema: "InvocationResultV1", status: "failed", invocationId: identity.invocationId, reason: "permission_denied", message: HELD_REFUSAL }, at);
    projectionChanged(db);
    console.log(`${name} may not use ${preview} in ${folder}: ${HELD_REFUSAL}`);
  }
  return JSON.stringify({ hookSpecificOutput: { hookEventName: call.event, permissionDecision: "deny", permissionDecisionReason: HELD_REFUSAL } });
};

// A hook left behind by a harness that is not attached still names its harness, the way a pass row does.
const attachmentOf = (db: DatabaseSync, harness: string): string =>
  (db.prepare("SELECT attachment_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached' ORDER BY created_at DESC LIMIT 1").get(harness) as { attachment_id: string } | undefined)?.attachment_id ?? `grant:${harness}`;

const identityOf = (db: DatabaseSync, harness: string, call: HookEvent, callId: string) => {
  const kind = kindOf(harness, call.tool, call.input);
  const preview = previewOf(call.tool, kind, call.input, call.cwd);
  const folder = basename(call.cwd) || "this folder";
  const name = names[harness]!;
  const outside = outsideFolder(kind, call);
  const address = canonicalJson({ schema: HARNESS_TOOL_SCHEMA, harness, session: call.session.slice(0, 128), folder: folder.slice(0, 128), tool: call.tool.slice(0, 128), kind, preview, label: short(`${verbs[kind][0]} ${preview} in ${folder}`, 300), accountLabel: `${name}'s own tools`, ...outside ? { outside: true } : {} })!;
  const attachmentId = attachmentOf(db, harness);
  const clientRequestId = `hook:${harness}:${sha256(`${call.session}:${callId}`).slice(0, 32)}`;
  return {
    kind, preview, folder, name, outside,
    identity: { invocationId: sha256(`${attachmentId}\u0000${clientRequestId}`), request: { attachmentId, clientRequestId, catalogueRevision: 0 }, resourceAddress: address, inputDigest: sha256(canonicalJson(call.input) ?? JSON.stringify(call.input)), requestInline: canonicalJson({ tool: call.tool, preview }) ?? null, policyContext: policyContext({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "allow", sourceMinimum: "allow", attachmentBound: !attachmentId.startsWith("grant:") }) },
  };
};

const inline = (value: unknown) => {
  const shown = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const canonical = canonicalJson({ bytes: Buffer.byteLength(shown), preview: short(shown, 2_000) })!;
  return { kind: "inline_json" as const, canonicalJson: canonical, sha256: sha256(canonical), mediaType: "application/json" as const, size: Buffer.byteLength(canonical) };
};

/** Before the call: an accepted row, so a call that never comes back still shows it began. */
const before = (db: DatabaseSync, harness: string, call: HookEvent): void => {
  if (call.callId === undefined || call.reviewOnly) return;
  const { identity, name, kind, preview, folder } = identityOf(db, harness, call, call.callId);
  if (beginInvocation(db, identity, new Date().toISOString()).status === "accepted") console.log(`${name} is about to ${verbs[kind][0].toLowerCase()} ${preview} in ${folder}`);
};

/** After the call: the row settles with what the call answered. A call ended earlier gets a row of its own, since it ran after all. */
const after = (db: DatabaseSync, harness: string, call: HookEvent, failed: boolean): void => {
  if (call.callId === undefined) return;
  let built = identityOf(db, harness, call, call.callId);
  const at = new Date().toISOString();
  let begun = beginInvocation(db, built.identity, at);
  if (begun.status !== "accepted" && !stillRunning(db, built.identity.invocationId)) { built = identityOf(db, harness, call, `${call.callId}:ran`); begun = beginInvocation(db, built.identity, at); }
  const { identity, name, kind, preview, folder } = built;
  if (!claimInvocation(db, identity.invocationId, at)) return;
  // OpenCode ends a call the person said no to in its own prompt with this error (1.x, then 2.x). Activity shows it as denied there.
  const denied = failed && harness === "opencode" && /rejected permission|declined this tool call/i.test(said(call.error) ?? "");
  if (denied) noteDeniedInHarness(db, identity.invocationId, at);
  settleInvocation(db, denied
    ? { schema: "InvocationResultV1", status: "failed", invocationId: identity.invocationId, reason: "permission_denied", message: `You said no in ${name}'s own prompt, so it did not run.` }
    : failed
      ? { schema: "InvocationResultV1", status: "failed", invocationId: identity.invocationId, reason: "dispatch_failed", message: short(said(call.error) ?? `${name} said this call failed.`, 2_000) }
      : { schema: "InvocationResultV1", status: "completed", invocationId: identity.invocationId, output: inline(call.response ?? null) }, at);
  console.log(`${name} ${failed ? `could not ${verbs[kind][0].toLowerCase()}` : verbs[kind][1]} ${preview} in ${folder}${denied ? ", as you said no" : ""}`);
};

const allow = (event: string): string => JSON.stringify({ hookSpecificOutput: { hookEventName: event, decision: { behavior: "allow" } } });
const deny = (event: string, message = "Denied in Connect."): string => JSON.stringify({ hookSpecificOutput: { hookEventName: event, decision: { behavior: "deny", message } } });

/* The ask names no call id. It is the newest call of this session with this input that has not yet run. */
const waitingCall = (db: DatabaseSync, harness: string, call: HookEvent, digest: string): string | undefined =>
  (db.prepare(`SELECT invocation_id FROM invocations WHERE attachment_id = ? AND input_digest = ? AND lifecycle_state = 'accepted' AND approval_decision IS NULL AND json_extract(resource_address, '$.schema') = '${HARNESS_TOOL_SCHEMA}' AND json_extract(resource_address, '$.session') = ? ORDER BY created_at DESC LIMIT 1`).get(attachmentOf(db, harness), digest, call.session.slice(0, 128)) as { invocation_id: string } | undefined)?.invocation_id;

/*
 * Droid's own ask types that name one call Connect can sort into a trust category. Any other type goes
 * to the person even with every kind allowed. So does a change, from any harness, to a file outside the
 * folder the harness works in.
 */
const droidAskTypes = new Set(["exec", "edit", "create", "apply_patch", "mcp_tool"]);
const settingMayAnswer = (harness: string, call: HookEvent, outside: boolean): boolean =>
  !outside && (harness !== "droid" || (call.askType !== undefined && droidAskTypes.has(call.askType) && (call.askPaths ?? []).every((path) => inFolder(call.cwd, path))));

/**
 * The owner's trust setting allows this kind of call for this harness: the harness gets yes at once,
 * so neither a card nor its own prompt shows. The call's ledger row says the setting allowed it.
 */
const allowedBySetting = (db: DatabaseSync, harness: string, call: HookEvent): string | undefined => {
  const built = identityOf(db, harness, call, "probe");
  if (!settingMayAnswer(harness, call, built.outside) || !harnessAskAllowed(db, harness, built.kind)) return undefined;
  const waiting = waitingCall(db, harness, call, built.identity.inputDigest);
  if (waiting !== undefined) { noteAllowedBySetting(db, waiting, new Date().toISOString()); projectionChanged(db); }
  console.log(`${built.name} may ${verbs[built.kind][0].toLowerCase()} ${built.preview} in ${built.folder}, as your setting allows`);
  return allow(call.event);
};

/** Check the same ask before saving a yes and again before handing it to the harness. */
export const harnessApprovalRefusal = (db: DatabaseSync, harness: unknown, attachmentId: string | undefined): string | undefined => {
  if (typeof harness !== "string" || !Object.hasOwn(names, harness) || isHeld(db, "harness", harness) || attachmentOf(db, harness) !== attachmentId) return "This harness is no longer available for this approval.";
  return harness !== "droid" && !phoneRemoteOn(db) ? "The phone remote went off." : undefined;
};

/**
 * The harness's own ask, as a normal approval in Connect, only while the phone remote is on: then the
 * window or the phone answers it. It never waits past the harness's hook timeout. With the phone remote
 * off, or no answer, the harness gets no decision and asks the person itself, as it would without Connect.
 * Droid, which Connect hosts, has no prompt of its own behind this: its ask always waits for the person
 * in Connect, for as long as an approval lasts, and no answer means no.
 */
const asked = async (db: DatabaseSync, harness: string, call: HookEvent, gone: () => boolean): Promise<string> => {
  const hosted = harness === "droid";
  if (isHeld(db, "harness", harness)) return hosted ? deny(call.event) : "";
  const allowed = allowedBySetting(db, harness, call);
  if (allowed !== undefined) return allowed;
  if (!hosted && !phoneRemoteOn(db)) return "";
  const built = identityOf(db, harness, call, `ask:${randomBytes(8).toString("hex")}`);
  const digest = built.identity.inputDigest;
  const waiting = waitingCall(db, harness, call, digest);
  const invocationId = waiting ?? built.identity.invocationId;
  if (waiting === undefined && beginInvocation(db, built.identity, new Date().toISOString()).status !== "accepted") return "";
  const continuationId = randomBytes(32).toString("hex");
  const pending = requestInvocationApproval(db, invocationId, { continuationId, continuationDigest: sha256(`${invocationId}:${continuationId}:${digest}`), prompt: short(`${built.name} asks to ${verbs[built.kind][0].toLowerCase()} ${built.preview} in ${built.folder}`, 2_000) }, new Date().toISOString());
  if (pending.status !== "pending") return "";
  projectionChanged(db);
  console.log(`${built.name} asks to ${verbs[built.kind][0].toLowerCase()} ${built.preview} in ${built.folder}. Waiting for an answer in Connect.`);
  // The same hold as a call to Connect's own tools: past it the call goes back to the harness, which asks itself.
  const deadline = Date.now() + (hosted ? approvalLifetimeMs(db) ?? Number.POSITIVE_INFINITY : Math.min(approvalLifetimeMs(db) ?? HARNESS_HOLD_MS, HARNESS_HOLD_MS));
  for (;;) {
    const row = db.prepare("SELECT lifecycle_state, approval_decision, failure_message FROM invocations WHERE invocation_id = ?").get(invocationId) as { lifecycle_state: string; approval_decision: string | null; failure_message: string | null };
    const approved = row.lifecycle_state === "accepted" && row.approval_decision === "approve";
    // Only the person's own Deny answers no. An ask that expired or that a restart closed leaves the harness to ask itself.
    if (!approved && row.lifecycle_state !== "approval_pending") return row.failure_message === OWNER_DENIED || hosted ? deny(call.event) : "";
    const refusal = harnessApprovalRefusal(db, harness, built.identity.request.attachmentId);
    if (refusal !== undefined) {
      const at = new Date().toISOString();
      if (approved) settleInvocation(db, { schema: "InvocationResultV1", status: "failed", invocationId, reason: "permission_denied", message: refusal }, at);
      else refusePendingApprovals(db, refusal, at, invocationId, "cancelled");
      projectionChanged(db);
      return hosted ? deny(call.event) : "";
    }
    if (approved) return allow(call.event);
    if (Date.now() >= deadline || gone()) break;
    await invocationMoved(invocationId, Math.min(1_000, deadline - Date.now()));
  }
  refusePendingApprovals(db, hosted ? `Nobody answered in Connect in time, so ${built.name} did not run it.` : `Nobody answered in Connect in time, so ${built.name} asked in its own window.`, new Date().toISOString(), invocationId, "cancelled");
  projectionChanged(db);
  return hosted ? deny(call.event) : "";
};

/*
 * OpenCode's own permission types that name one call Connect can sort into a trust category. Every
 * other type goes to the person: a folder outside the project, a repeated call, and any type OpenCode adds later.
 */
const openCodeAskTypes = new Set(["bash", "shell", "edit", "read", "glob", "grep", "list", "webfetch", "websearch", "codesearch"]);

/** OpenCode's own permission prompt, with the call it asks for. */
export interface OpenCodeAsk { readonly permission: string; readonly session: string; readonly folder: string; readonly tool: string; readonly input: Record<string, unknown>; readonly callId: string }

/** Whether the owner's trust setting answers this OpenCode prompt, so it never reaches the person. */
export const openCodeAskAllowed = (db: DatabaseSync, ask: OpenCodeAsk): boolean =>
  openCodeAskTypes.has(ask.permission) && harnessAskAllowed(db, "opencode", kindOf("opencode", ask.tool, ask.input));

/** Notes, on the call's ledger row, that the owner's setting answered OpenCode's prompt. The hook may have begun that row already. */
export const noteOpenCodeAllowed = (db: DatabaseSync, ask: OpenCodeAsk): void => {
  const call: HookEvent = { event: "PermissionRequest", session: ask.session, cwd: ask.folder, tool: ask.tool, input: ask.input, callId: ask.callId, reviewOnly: false };
  const { identity, name, kind, preview, folder } = identityOf(db, "opencode", call, ask.callId);
  const at = new Date().toISOString();
  beginInvocation(db, identity, at);
  if (stillRunning(db, identity.invocationId)) { noteAllowedBySetting(db, identity.invocationId, at); projectionChanged(db); }
  console.log(`${name} may ${verbs[kind][0].toLowerCase()} ${preview} in ${folder}, as your setting allows`);
};

/** A harness's own questions for the person, with the choices each offers, as the carrier sends them. */
const questionsOf = (input: Record<string, unknown>): HarnessQuestionItemV1[] => (Array.isArray(input.questions) ? input.questions.slice(0, 8) : []).map(record).flatMap((asked) => {
  const question = said(asked.question);
  if (question === undefined) return [];
  const options = (Array.isArray(asked.options) ? asked.options.slice(0, 12) : []).map(record).flatMap((option) => said(option.label) === undefined ? [] : [{ label: said(option.label)!.slice(0, 200), ...said(option.description) === undefined ? {} : { description: said(option.description)!.slice(0, 500) } }]);
  return [{ ...said(asked.topic) === undefined ? {} : { topic: said(asked.topic)!.slice(0, 80) }, question: question.slice(0, 2_000), options }];
});

/** The harness's own questions wait for the person in Connect. The answer is one text for each question, or nothing for a decline. */
const questioned = async (db: DatabaseSync, harness: string, call: HookEvent, gone: () => boolean): Promise<string> => {
  const questions = questionsOf(call.input);
  if (questions.length === 0) return "";
  const answers = await askHarnessQuestion(db, names[harness]!, call.cwd, questions, gone);
  return answers === undefined ? "" : JSON.stringify({ answers });
};

/** Answers one hook call. The body is what the harness reads on its stdout: empty means no decision. */
export const harnessHook = async (db: DatabaseSync, harness: string, raw: string, gone: () => boolean): Promise<string> => {
  if (!Object.hasOwn(names, harness)) return "";
  const call = eventOf(raw);
  if (call === undefined) return "";
  if (await heldRefuses(harness, call)) return refuseHeld(db, harness, call);
  if (call.tool === "" || connectsOwn(call.tool)) return "";
  if (call.event === "PreToolUse") before(db, harness, call);
  else if (call.event === "PostToolUse") after(db, harness, call, false);
  else if (call.event === "PostToolUseFailure") after(db, harness, call, true);
  else if (call.event === "PermissionRequest") return await asked(db, harness, call, gone);
  else if (call.event === "AskUser") return await questioned(db, harness, call, gone);
  else return "";
  projectionChanged(db);
  return "";
};

/* What Always allow on a harness's own ask covers, in the owner's words. */
const kindWords: Readonly<Record<keyof typeof HARNESS_ASKS, string>> = { change: "change files", delete: "delete files", shell: "run commands", network: "use the web", mcp: "use its other tools" };

/** The trust key Always allow on a harness's own ask sets, for that harness only. A read has none, and neither has a change outside the folder the harness works in. */
export const harnessAlwaysKey = (address: Record<string, unknown>): { readonly agentId: string; readonly key: (typeof HARNESS_ASKS)[keyof typeof HARNESS_ASKS] } | undefined =>
  typeof address.harness === "string" && Object.hasOwn(names, address.harness) && typeof address.kind === "string" && Object.hasOwn(HARNESS_ASKS, address.kind) && address.outside !== true
    ? { agentId: address.harness, key: HARNESS_ASKS[address.kind as keyof typeof HARNESS_ASKS] } : undefined;

/** The card for a harness's own ask: which harness, what it runs, and where. Always allow covers this kind of call for this harness. */
export const harnessToolCard = (address: Record<string, unknown>, fallback: string, requestInline: string | null): ApprovalCardV1 => {
  const harness = names[String(address.harness)] ?? fallback;
  const always = harnessAlwaysKey(address) === undefined ? undefined : `Always allow ${harness} to ${kindWords[address.kind as keyof typeof HARNESS_ASKS]}`;
  const shown = typeof address.preview === "string" ? address.preview : "";
  const tool = (() => { try { return String((JSON.parse(requestInline ?? "{}") as { tool?: unknown }).tool ?? address.tool); } catch { return String(address.tool); } })();
  const outside = address.outside === true ? { outside: true as const, reason: `It names a file outside the folder ${harness} works in, so Connect asks each time.` } : {};
  return { harness, tool: `${harness}'s own ${tool} tool`, fields: [{ label: "What it does", value: shown }, { label: "Folder", value: String(address.folder ?? "") }], remember: always !== undefined, ...(always === undefined ? {} : { rememberLabel: always }), sends: true, ...(address.kind === "delete" ? { destructive: true as const } : {}), ...outside };
};

/** Always allow on a harness's own waiting ask: the owner's choice for that kind of call, for that harness, so it does not ask again. */
export const rememberHarnessAsk = (db: DatabaseSync, invocationId: string, at: string): boolean => {
  const row = db.prepare(`SELECT resource_address FROM invocations WHERE invocation_id = ? AND lifecycle_state = 'approval_pending' AND json_extract(resource_address, '$.schema') = '${HARNESS_TOOL_SCHEMA}'`).get(invocationId) as { resource_address: string } | undefined;
  const always = row === undefined ? undefined : harnessAlwaysKey(record(JSON.parse(row.resource_address) as unknown));
  if (always === undefined) return false;
  setTrust(db, `harness:${always.agentId}`, always.key, false, at);
  projectionChanged(db);
  return true;
};

/** After Allow, the harness runs the call itself. The answer waits a little for it to finish; a call still running reads as not known yet. */
export const settledHarnessCall = async (db: DatabaseSync, invocationId: string): Promise<InvocationOutcomeV1> => {
  const deadline = Date.now() + 20_000;
  while (stillRunning(db, invocationId) && Date.now() < deadline) await invocationMoved(invocationId, Math.min(2_000, deadline - Date.now()));
  return (stillRunning(db, invocationId) ? undefined : replayInvocation(db, invocationId)) ?? { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: invocationId, reason: "provider_timeout" };
};

// The last state Activity holds for each harness, so a restart does not say it again. A harness
// with no "watched" or "needs_trust" row never had Connect's hook in place: it was attached before
// Connect had one, so a hook missing there was never taken out, and Connect puts it in.
const seen = new Map<string, string>();
const placed = new Set<string>();
const remember = (agentId: string, state: string): void => { seen.set(agentId, state); if (state !== "removed") placed.add(agentId); };
const note = (db: DatabaseSync, agentId: string, state: string, text: string): void => {
  remember(agentId, state);
  db.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES (?, 'harness_hook', ?, 'harness', ?, ?)").run(`harness:${agentId}`, JSON.stringify(state), text, new Date().toISOString());
  console.log(text);
};

// Codex runs a hook only once it is trusted. Each time Codex's hook file changes, Connect trusts its own hook there:
// after an attach, after a Connect update writes its hook anew, and once after each start.
const trustChecked = new Map<string, string | undefined>();
const trusting = new Set<string>();
const followCodexTrust = (db: DatabaseSync, configPath: string, binaryPath: string): boolean => {
  if (trusting.has(configPath)) return true;
  if (placed.has("codex")) refreshCodexHooks(configPath); else followCodexHooks(configPath, true);
  const hooks = codexHooksText(configPath);
  if (carrierState("codex", configPath) === "removed" || trustChecked.get(configPath) === hooks) return false;
  trusting.add(configPath);
  void trustConnectHooks(binaryPath, configPath).then((result) => {
    trustChecked.set(configPath, hooks);
    trusting.delete(configPath);
    if ("refused" in result) note(db, "codex", "needs_trust", `${result.refused} Open Codex, type /hooks, and trust the Enclavis Connect hooks. Until then Connect does not see Codex's own tools.`);
    else if (result.wrote && carrierState("codex", configPath) === "watched") note(db, "codex", "watched", "Connect sees Codex's own tools now");
    else return;
    projectionChanged(db);
  });
  return true;
};

/** Writes to Activity when a person takes a carrier out, or puts it back. Checks every two seconds. */
export const watchHarnessHooks = (db: DatabaseSync): void => {
  const attached = db.prepare("SELECT agent_id, config_path, binary_path FROM attachments WHERE lifecycle_state = 'attached' GROUP BY agent_id").all() as { agent_id: string; config_path: string; binary_path: string }[];
  let changed = false;
  // A detach takes Connect's trust out of Codex, so the next attach checks again.
  for (const path of trustChecked.keys()) if (!attached.some((row) => row.agent_id === "codex" && row.config_path === path)) trustChecked.delete(path);
  for (const { agent_id: agentId, config_path: configPath, binary_path: binaryPath } of attached) {
    if (agentId === "codex" && followCodexTrust(db, configPath, binaryPath)) continue;
    const state = carrierState(agentId, configPath);
    const was = seen.get(agentId);
    if (state === undefined || state === was) continue;
    if (state === "removed" && !placed.has(agentId)) { if (agentId === "claude-code") followClaudeHooks(configPath); continue; }
    const name = names[agentId]!;
    note(db, agentId, state, state === "watched" ? `Connect sees ${name}'s own tools ${was === "removed" ? "again" : "now"}` : state === "needs_trust" ? `${name} has not trusted Connect's hooks yet, so Connect does not see its own tools` : `Connect's hook was taken out of ${name}, so Connect no longer sees its own tools`);
    changed = true;
  }
  if (changed) projectionChanged(db);
};
export const startWatchingHarnessHooks = (clock: BackgroundClock, db: DatabaseSync): void => {
  for (const row of db.prepare("SELECT scope, value_json FROM trust_changes WHERE key = 'harness_hook' ORDER BY seq").all() as { scope: string; value_json: string }[]) remember(row.scope.replace(/^harness:/, ""), JSON.parse(row.value_json) as string);
  clock.every({ name: "harness_hooks_watch", everyMs: 2_000, now: true, run: () => watchHarnessHooks(db) });
};
/** What the harness card says about its own tools, from the same reading the watcher makes. Nothing while Connect still trusts Codex's hook. */
export const ownToolsState = (agentId: string, configPath: string | undefined): "watched" | "removed" | "needs_trust" | undefined => {
  const state = configPath === undefined ? undefined : carrierState(agentId, configPath);
  return state === "needs_trust" && agentId === "codex" && (trusting.has(configPath!) || trustChecked.get(configPath!) !== codexHooksText(configPath!)) ? undefined : state;
};
