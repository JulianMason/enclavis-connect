/* The one press set up as the window runs it. The finding and the order live in the core's
   set-up contract, which `enclavis-connect setup` runs too; this file only keeps its progress
   across pages and says the outcome. */
import { useSyncExternalStore } from "react";
import { toast } from "sonner";

import { changeAgent, findSetUp, runSetUp, type ControlAsk, type SetUpLineV1 } from "../../../../packages/connect/src/contracts/set-up";
import type { ControlStatusV1, EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { factsFor } from "../data/agents";
import type { Thing } from "../data/types";
import { envelope, errorText, record, sameCommand } from "./change";
import { checkSignIn } from "./found-sign-ins";
import { keychainSaid } from "./keychain";
import { heardRepair } from "./repair-said";
import { createControlTransport } from "./transport";
import type { ControlTransport } from "./types";

let transport: ControlTransport | undefined;
const port = (): ControlTransport => transport ??= createControlTransport();
const ask: ControlAsk = (actionId, operation, input) => port().action(envelope(actionId, operation, input));

type SetupLine = SetUpLineV1 & {
  readonly check?: { readonly attachmentId?: string; readonly generation: number };
  readonly capabilities?: { readonly model: boolean; readonly tools: boolean };
};
export interface SetUpView {
  readonly phase: "idle" | "finding" | "ready" | "running" | "settled";
  readonly lines: readonly SetupLine[];
  readonly needsModel: boolean;
  /** Ticks the person changed by hand, by line. */
  readonly flips: ReadonlyMap<string, boolean>;
  readonly error?: string;
}
let view: SetUpView = { phase: "idle", lines: [], needsModel: false, flips: new Map() };
const heard = new Set<() => void>();
const set = (next: Partial<SetUpView>) => { view = { ...view, ...next }; heard.forEach((listener) => listener()); };
const subscribe = (listener: () => void) => { heard.add(listener); return () => { heard.delete(listener); }; };
export const useSetUp = (): SetUpView => useSyncExternalStore(subscribe, () => view);

export const ticked = (line: SetUpLineV1, flips: SetUpView["flips"] = view.flips): boolean => line.state === "todo" && (flips.get(line.id) ?? !line.off);
export const flip = (id: string, on: boolean) => set({ flips: new Map(view.flips).set(id, on) });

// Keep the last outstanding checks across page changes and incomplete status reads.
// Only a fresh model check for the same attachment can retire a restored line.
export const waitingForAccess = (line: SetUpLineV1) => line.need === "allow" && (line.state === "done" || line.state === "skipped");
export const checkingAccess = (line: SetUpLineV1) => waitingForAccess(line) || line.reason === "hosted_grant_required" || line.reason === "model_check_failed" || line.reason === "attachment_changed";
export const modelAttachment = (thing: Thing) => {
  const app = thing.agentControl;
  return !!(app?.attached && app.installed && app.supported && app.modelCapable && !app.needsDetach && !app.needsRepair &&
    app.attachmentId && app.generation && Number.isSafeInteger(app.generation) && app.generation > 0 && thing.pane === "certified" &&
    (thing.state === "Ready" || thing.state === "Update available"));
};
const setupAgents = ({ product, paused }: ControlStatusV1) => {
  if (paused || product.daemon.status !== "healthy" || keychainSaid(product.daemon.diagnostics.credentialStore) ||
      [product.agentAccess, product.connections, product.enclavisConnections, product.catalogue].some(part => part.status === "degraded" && part.degradation === "stale_projection")) throw new Error("Connect isn’t ready. Check again before continuing setup.");
  return product.agentAccess.agents;
};
// The shared CLI flow can fall back to assumed capabilities on a failed status read.
// The window has a choice to honour: require a matching app on the pre-attach read.
type Attachment = { generation: number; toolsOnly: boolean };
const checkedRun = (lines: readonly SetupLine[], applied: Map<string, Attachment>, modelFailed = () => false): ControlAsk => {
  let agents: ReturnType<typeof setupAgents> = [];
  const plans = new Map<string, { agent: string; digest: string; generation: number; toolsOnly: boolean; modelOnly: boolean }>();
  const checked = checkSignIn(ask, lines.flatMap(line => line.signIn ? [line.signIn] : []));
  return async (id, operation, input) => {
    if (id === "product.status") {
      agents = [];
      const status = await ask(id, operation, input);
      agents = setupAgents(status as ControlStatusV1);
      return status;
    }
    if (id !== "agents.attach") return checked(id, operation, input);
    if (operation === "prepare") {
      const app = agents.find(item => item.agentId === input.agentId);
      const choice = lines.find(line => line.kind === "harness" && line.agentId === input.agentId && line.state === "todo");
      if (!app || !app.installed || app.detecting || app.certified !== true || app.supported !== true || app.attachmentKind !== "certified_agent" || app.attached || app.needsDetach || app.needsRepair || app.configurationPending ||
          !choice || choice.label !== app.displayName || !choice.capabilities || choice.capabilities.model !== app.modelCapable || choice.capabilities.tools !== app.toolsCapable ||
          (input.kind === "attach_model" ? !app.modelCapable : input.kind !== "attach" || !app.toolsCapable)) {
        throw new Error("Connect couldn’t confirm this app is ready to attach. Check it in Harnesses and try again.");
      }
      if (app.modelCapable && modelFailed()) throw new Error("A selected model wasn’t added. Review your providers before trying again.");
      const answer = await ask(id, operation, input);
      const plan = record(answer);
      if (plan?.status === "ready") {
        // A vendor install can reserve its generation before the normal attachment.
        const reserved = app.generation > 0 && plan.expectedGeneration === app.generation && plan.nextGeneration === app.generation;
        if (plan.schema !== "AgentPlanV1" || !sameCommand(plan.command, { agentId: app.agentId, kind: input.kind }) || plan.expectedGeneration !== app.generation ||
            (input.kind === "attach_model" ? plan.attachmentMode !== "model_only" : plan.attachmentMode !== "mcp_only" && (plan.attachmentMode !== undefined || !app.modelCapable)) ||
            typeof plan.planId !== "string" || !plan.planId || typeof plan.planDigest !== "string" || !plan.planDigest || typeof plan.nextGeneration !== "number" ||
            !Number.isSafeInteger(plan.nextGeneration) || plan.nextGeneration < 1 || (!reserved && plan.nextGeneration !== app.lastGeneration + 1)) {
          throw new Error("This app changed. Review it in Harnesses before trying again.");
        }
        plans.set(plan.planId, { agent: app.agentId, digest: plan.planDigest, generation: plan.nextGeneration, toolsOnly: plan.attachmentMode === "mcp_only", modelOnly: input.kind === "attach_model" });
      }
      return answer;
    }
    const plan = typeof input.planId === "string" && plans.get(input.planId);
    if (!plan || operation !== "commit" || plan.digest !== input.planDigest) throw new Error("Check the app’s setup plan again.");
    const answer = await ask(id, operation, input);
    const result = record(answer);
    if (result?.status === "acquired" || result?.status === "updated") throw new Error("Connect couldn’t confirm the attachment. Review it in Harnesses.");
    if (result?.status === "applied") {
      const verification = record(result.verification);
      const model = verification?.modelCanary;
      const tools = verification?.mcpToolCanary;
      if (result.schema !== "AgentResultV1" || result.planId !== input.planId || result.planDigest !== plan.digest || result.currentGeneration !== plan.generation ||
          (model !== "pass" && model !== "not_configured") || (tools !== "pass" && tools !== "not_configured") ||
          verification?.attachmentMode !== (model === "not_configured" ? "mcp_only" : tools === "not_configured" ? "model_only" : "model_and_tools") ||
          plan.modelOnly && tools !== "not_configured" || plan.toolsOnly !== (model === "not_configured" && tools === "pass")) throw new Error("Connect couldn’t confirm the attachment. Review it in Harnesses.");
      applied.set(plan.agent, { generation: plan.generation, toolsOnly: plan.toolsOnly });
    }
    return answer;
  };
};
// A tools-only plan tests just tools. Only a hosted model defers both checks.
const withReceipt = (line: SetUpLineV1, applied: Map<string, Attachment>): SetupLine => {
  if (line.state !== "done" || !line.agentId) return line;
  const receipt = applied.get(line.agentId);
  if (receipt?.toolsOnly) return { ...line, need: undefined, said: "Attached for tools only. This app uses its own model." };
  return receipt && waitingForAccess(line) ? { ...line, check: { generation: receipt.generation } } : line;
};
const failedCheck = { state: "failed", need: "fix", reason: "model_check_failed", said: "Connect will retry when it reconnects to Enclavis." } as const;
// Use the same snapshot as discovery. A later poll may already describe another attachment.
const discover = async () => {
  let agents: ControlStatusV1["product"]["agentAccess"]["agents"] = [];
  const found = await findSetUp(async (actionId, operation, input) => {
    const result = await ask(actionId, operation, input);
    if (actionId === "product.status") agents = setupAgents(result as ControlStatusV1);
    return result;
  });
  const lines: SetupLine[] = found.lines.map(line => {
    const app = line.kind === "harness" && agents.find(a => a.agentId === line.agentId);
    if (!app) return line;
    if (app.needsRepair) return { ...line, state: "needs_person", need: "fix", reason: "repair_required", said: "Review the repair on the harness page before continuing." };
    if (line.state === "todo") {
      if (app.attachmentKind !== "certified_agent" || app.supported !== true || app.configurationPending || typeof app.modelCapable !== "boolean" || typeof app.toolsCapable !== "boolean" || !app.modelCapable && !app.toolsCapable) {
        return { ...line, state: "needs_person", need: "fix", reason: "app_unconfirmed", said: "Open the harness page to check whether this app can attach." };
      }
      return { ...line, capabilities: { model: app.modelCapable, tools: app.toolsCapable } };
    }
    if (!app.enclavisModels) return line;
    const pending = app.enclavisModels === "failed" ? { ...line, ...failedCheck } : line;
    return app.attachmentId && app.generation ? { ...pending, check: { attachmentId: app.attachmentId, generation: app.generation } } : pending;
  });
  for (const old of view.lines.filter(checkingAccess)) {
    const at = lines.findIndex(line => line.id === old.id);
    if (at < 0) lines.push(old); else lines[at] = old;
  }
  return { ...found, lines };
};
export const currentSetup = (view: SetUpView, agents: readonly Thing[], account?: EnclavisAccountSnapshotV1): SetUpView => {
  if (view.phase === "finding" || view.phase === "running") return view;
  const lines = [...view.lines];
  let changed = false;
  for (const thing of agents) {
    const { agentControl: app, name } = thing;
    if (!app?.attached || !app.attachmentId || !app.generation || !Number.isSafeInteger(app.generation) || app.generation < 1 || app.needsRepair || app.needsDetach) continue;
    const index = lines.findIndex(line => line.kind === "harness" && line.agentId === app.agentId);
    const old = lines[index];
    const check = { attachmentId: app.attachmentId, generation: app.generation };
    // Once a replacement has been seen, an older poll (even the original
    // attachment returning) cannot stand in for the person's review.
    if (old?.reason === "attachment_changed" || old?.check && old.check.generation > check.generation) continue;
    const replaced = old?.check && (old.check.generation !== check.generation || old.check.attachmentId !== undefined && old.check.attachmentId !== check.attachmentId);
    if (replaced || !app.enclavisModels) {
      if (!old) continue;
      if (replaced || checkingAccess(old) && !old.check && app.modelAttached === true) {
        lines[index] = { ...old, state: "needs_person", need: "fix", reason: "attachment_changed", said: "Connect couldn’t match the previous check to this attachment. Review its current access." };
      } else if (checkingAccess(old) && (app.modelAttached !== true || !modelAttachment(thing) || account?.state !== "ready" || account.channel?.refusal?.attachmentIds.includes(app.attachmentId))) {
        if (!old.check || old.check.attachmentId) continue;
        lines[index] = { ...old, check };
      } else {
        if (!checkingAccess(old) && old.state !== "todo" && old.reason !== "repair_required") continue;
        lines[index] = { kind: "harness", id: old.id, agentId: app.agentId, label: name, state: "skipped", said: "Already attached." };
      }
      changed = true;
      continue;
    }
    const failed = app.enclavisModels === "failed";
    if (old?.check?.attachmentId && !replaced && (failed ? old.reason === "model_check_failed" : waitingForAccess(old))) continue;
    const line: SetupLine = { kind: "harness", id: `harness:${app.agentId}`, agentId: app.agentId, label: name, check,
      ...(failed ? failedCheck
        : { state: "skipped", need: "allow", said: "Check model access in Account." } as const) };
    if (old) lines[index] = line; else lines.push(line);
    changed = true;
  }
  return changed ? { ...view, lines, phase: view.phase === "idle" ? "ready" : view.phase } : view;
};
export const rememberAccess = (agents: readonly Thing[], account?: EnclavisAccountSnapshotV1) => {
  const next = currentSetup(view, agents, account);
  if (next !== view) set(next);
};
export const reviewAttachment = (id: string) => {
  set({ lines: view.lines.filter(line => line.id !== id || !checkingAccess(line)) });
};

const sameChoice = (before: SetupLine, after: SetupLine) => before.kind === after.kind && before.label === after.label &&
  before.capabilities?.model === after.capabilities?.model && before.capabilities?.tools === after.capabilities?.tools &&
  before.off === after.off && before.heldBack === after.heldBack && before.detail === after.detail && before.note === after.note &&
  before.agentId === after.agentId && before.signIn?.source === after.signIn?.source && before.signIn?.harness === after.signIn?.harness &&
  before.signIn?.planLabel === after.signIn?.planLabel && before.signIn?.ticked === after.signIn?.ticked &&
  before.signIn?.provider === after.signIn?.provider && before.signIn?.endpoint === after.signIn?.endpoint &&
  before.signIn?.profile === after.signIn?.profile && before.signIn?.keychain === after.signIn?.keychain && before.signIn?.plan === after.signIn?.plan &&
  before.signIn?.warning === after.signIn?.warning && before.signIn?.expired === after.signIn?.expired &&
  (before.state !== "todo" || before.need === after.need);

export const findNow = async () => {
  if (view.phase === "finding" || view.phase === "running") return;
  set({ phase: "finding" });
  try {
    const found = await discover();
    const flips = new Map(view.flips);
    for (const line of found.lines) {
      const old = view.lines.find((previous) => previous.id === line.id);
      if (line.state === "todo" && (old ? !sameChoice(old, line) : flips.get(line.id))) flips.set(line.id, false);
    }
    set({ phase: "ready", lines: found.lines, flips, needsModel: found.needsModel, error: undefined });
  }
  catch (error) { set({ phase: "ready", error: errorText(error) }); }
};

/** Runs the ticked lines, or one line again. It reads the Mac again first, so a line already settled elsewhere is not run twice. */
export const setUpNow = async (refresh?: () => unknown, only?: string) => {
  if (view.phase === "running" || view.phase === "finding") return;
  // The second scan may remove choices, never consent to a new one on the person's behalf.
  const previous = new Map(view.lines.map((line) => [line.id, line]));
  const selected = new Set(view.lines.filter((line) => only === undefined ? ticked(line) : line.id === only).map((line) => line.id));
  set({ phase: "running", error: undefined });
  try {
    const found = await discover();
    const picked = new Set<string>();
    const flips = new Map(view.flips);
    const lines = found.lines.map((line) => {
      if (line.state !== "todo") return line;
      const prior = previous.get(line.id);
      if (!prior || !sameChoice(prior, line)) flips.set(line.id, false);
      else if (selected.has(line.id)) picked.add(line.id);
      else if (prior.state === "failed" || prior.state === "needs_person") return prior;
      else if (prior.state !== "todo") flips.set(line.id, false);
      return line;
    });
    // Do not attach a selected app against a different source if a selected model disappeared.
    if (!picked.size || [...selected].some(id => previous.get(id)?.kind === "model" && !picked.has(id))) {
      set({ phase: "ready", lines, flips, needsModel: found.needsModel });
      toast("Setup changed. Review the available choices.");
      return;
    }
    set({ lines, flips, needsModel: found.needsModel });
    const applied = new Map<string, Attachment>();
    const modelFailed = () => view.lines.some(line => picked.has(line.id) && line.kind === "model" && line.state !== "done" && line.state !== "skipped");
    const tracked = (line: SetUpLineV1) => withReceipt(line, applied);
    const done = await runSetUp(checkedRun(lines, applied, modelFailed), { ...found, lines }, picked, (line) => {
      if (line.kind === "harness" && line.agentId && (line.state === "done" || line.state === "failed")) heardRepair(line.agentId, line.state === "done" ? undefined : line.said);
      set({ lines: view.lines.map((one) => one.id === line.id ? tracked(line) : one) });
    });
    set({ phase: "settled", lines: done.lines.map(tracked), needsModel: done.needsModel });
  } catch (error) { set({ phase: "settled", error: errorText(error) }); }
  finally { await refresh?.(); }
};

const openPage = (name: string, url: string | undefined) => {
  if (!url) { toast.error(`Connect has no install page for ${name}. Search for ${name} on its maker's site.`); return; }
  void port().openAuthorization(url).catch((error) => toast.error(errorText(error)));
};

/** Installs a harness Connect can fetch itself, with its progress in one toast. One it cannot fetch opens the maker's install page. */
export const installHarness = async (name: string, thing: Thing | undefined, refresh?: () => unknown) => {
  const control = thing?.agentControl;
  const page = control?.page ?? factsFor(name)?.page;
  if (!control?.acquire) { openPage(name, page); if (page) toast(`After installing ${name}, return to Home to finish setup.`); return; }
  const id = toast.loading(`Installing ${name}`);
  const change = await changeAgent(ask, "acquire", control.agentId);
  if (change.state === "done") toast.success(`${name} is installed. Attach it to use it with Connect.`, { id });
  else if (change.state === "pending") { openPage(name, change.url ?? page); toast(`${change.said ?? "Finish the install in your browser."} Return to Home to finish setup.`, { id }); }
  else toast.error(change.said ?? `${name} did not install.`, { id, ...(page ? { action: { label: "Open the install page", onClick: () => openPage(name, page) } } : {}) });
  await refresh?.();
};

/** Attaches every harness found on this Mac at once, each with its own test. */
export const attachAll = async (things: readonly Thing[], refresh?: () => unknown) => {
  const lines = things.flatMap((thing): SetupLine[] => thing.agentControl ? [{ id: `harness:${thing.agentControl.agentId}`, kind: "harness", label: thing.name, agentId: thing.agentControl.agentId, state: "todo",
    capabilities: { model: thing.agentControl.modelCapable, tools: thing.agentControl.toolsCapable } }] : []);
  const id = toast.loading(`Attaching ${lines.length} harnesses`);
  const applied = new Map<string, Attachment>();
  const done = await runSetUp(checkedRun(lines, applied), { schema: "SetUpResultV1", lines, needsModel: false, changed: 0 });
  const missed = done.lines.filter((line) => line.state !== "done");
  const waiting = done.lines.map(line => withReceipt(line, applied)).filter(waitingForAccess);
  if (waiting.length) {
    const merged = new Map(view.lines.map(line => [line.id, line]));
    for (const line of waiting) {
      const old = merged.get(line.id);
      if (!old || !checkingAccess(old)) merged.set(line.id, line);
    }
    set({ phase: view.phase === "idle" ? "ready" : view.phase, lines: [...merged.values()] });
  }
  const toolsOnly = done.lines.filter(line => line.agentId && applied.get(line.agentId)?.toolsOnly);
  const access = waiting.length ? `Check model access for ${waiting.map(line => line.label).join(", ")} in Account.` : "";
  if (missed.length) toast.error(missed.map((line) => `${line.label} did not attach. ${line.said ?? ""}`.trim()).join(" "), { id, description: access });
  else if (waiting.length) toast(access, { id });
  else if (toolsOnly.length) toast(`Attached ${lines.length} harnesses. Tools only: ${toolsOnly.map(line => line.label).join(", ")}.`, { id });
  else toast.success(`Attached ${lines.length} harnesses. Start a new session in each to use Connect.`, { id });
  await refresh?.();
};
