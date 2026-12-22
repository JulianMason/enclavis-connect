/*
 * A settings change a paired device, such as the Enclavis web, asks the owner for (browser-access.ts
 * deviceAsk). Connect names the change in its own words from what the device sent, and the window
 * shows who asked. Nothing runs before the owner's yes. On Approve Connect runs exactly that change as
 * the window, once; choosing a model is a prepare and then its commit. Activity says which device asked
 * and who approved or declined it: the window, or a paired phone. The Enclavis web link's change runs with no
 * ask (command-dispatcher.ts linkedChange), and Activity says it came over the link. A model delegation the
 * link issues lasts at most an hour.
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { EMPTY_AGENTS } from "../../contracts/empty.js";
import { projectNameOf, sessionScope } from "../agents/memory-project.js";
import { cloudConnectionOf } from "../credentials/cloud-lease.js";
import { delegationRefused, modelDelegations } from "../persistence/harness-token-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { agentLabelFor } from "../projection/agent-label.js";
import { noteProgramChange, type ProgramPlan, type ProgramSetup } from "./browser-access.js";
import { offeredRows } from "./cloud-connections.js";
import type { CommandResponse } from "./connection-commands.js";
import { delegationWords } from "./delegation-ask.js";
import { toolkitLabel } from "./governance-commands.js";

type Input = Readonly<Record<string, unknown>>;
export type RemoteChangeV1 = { readonly actionId: string; readonly operation: string; readonly input: Input; readonly who: string };
type Named = ProgramPlan & { readonly asked: RemoteChangeV1; readonly label: string };
/** Runs one control action as the Connect window. */
type AsWindow = (actionId: string, operation: string, input: unknown) => Promise<CommandResponse>;

const LABELS: Readonly<Record<string, string>> = {
  "connections.select_model": "Choose a model",
  "models.set_enabled": "Turn a model on or off",
  "trust.change": "Change a trust setting",
  "agent_approvals.change": "Change agent approvals",
  "memory.change": "Change Brain's mode",
  "devices.pair_computer": "Pair your cloud computer",
  "tokens.change delegate": "Delegate your models",
  "tokens.change revoke": "Revoke a model delegation",
};
const HOUR = 3_600_000;
const MEMORY_LABELS: Readonly<Record<string, string>> = { source: "Change what Brain learns from", import: "Import a session", sessions: "Change what Brain reads", backfill_start: "Learn from past sessions", backfill_resume: "Learn from past sessions" };
const body = (answer: CommandResponse): Record<string, unknown> => { try { return JSON.parse(answer.body) as Record<string, unknown>; } catch { return {}; } };

export const createRemoteChangeAsk = (database: DatabaseSync, asWindow: AsWindow): ProgramSetup<Named, RemoteChangeV1> => {
  const connectionLabel = async (connectionId: unknown): Promise<string | undefined> => {
    const models = body(await asWindow("connections.snapshot", "query", {})).models as readonly { connectionId: string; label: string }[] | undefined;
    return models?.find((model) => model.connectionId === connectionId)?.label;
  };
  /** Connect's own words for the change, or why it cannot be asked. */
  const words = async ({ actionId, input }: RemoteChangeV1): Promise<string | { readonly refused: string }> => {
    if (actionId === "connections.select_model" || actionId === "models.set_enabled") {
      const label = await connectionLabel(input.connectionId);
      if (label === undefined) return { refused: "That connection is not on this Mac." };
      if (actionId === "connections.select_model") return `Use ${String(input.modelKey)} for ${label}`;
      return typeof input.enabled === "boolean" ? `Turn ${label} ${input.enabled ? "on" : "off"}` : { refused: "Say whether to turn it on or off." };
    }
    if (actionId === "trust.change") {
      const preview = await asWindow("trust.preview", "query", input);
      const label = body(preview).label;
      if (preview.status !== 200 || typeof label !== "string") return { refused: "Connect has no such trust setting." };
      const where = typeof input.scope === "string" && input.scope !== "home" ? ` for ${input.scope}` : "";
      return "preset" in input ? `Use ${label}` : typeof input.value === "boolean" ? `Turn ${input.value ? "on" : "off"} “${label}”${where}` : `Set “${label}” to ${JSON.stringify(input.value)}${where}`;
    }
    if (actionId === "memory.change" && input.op === "source") {
      const label = offeredRows(database).find((row) => cloudConnectionOf(row.accountLabel) === input.connectionId)?.label;
      if (label === undefined) return { refused: "That source is not on this Mac." };
      const back = typeof input.back === "number" ? `, ${input.back} days back` : "";
      return input.enabled === false ? `Stop Brain learning from ${label}` : `Let Brain learn from ${label}${back}${input.filters === undefined ? "" : ", with new filters"}`;
    }
    // Only the Enclavis web link sends these (phone-actions.ts linkSeatChange), and they run with no ask.
    const project = projectNameOf(database, sessionScope(String(input.project)) ?? String(input.project));
    if (actionId === "memory.change" && input.op === "import") return `Import the ${String(input.from)} session ${String(input.session)} into ${String(input.to)} in ${project}`;
    if (actionId === "memory.change" && input.op === "sessions") return `${input.enabled === true ? "Let" : "Stop letting"} Brain read the sessions in ${project}`;
    if (actionId === "memory.change" && (input.op === "backfill_start" || input.op === "backfill_resume")) return `${input.op === "backfill_start" ? "Start" : "Resume"} learning from past sessions`;
    if (actionId === "memory.change") {
      const mode = ({ on: "On", learn_only: "Learn only" } as Readonly<Record<string, string>>)[String(input.mode)];
      return input.op === "mode" && typeof input.agentId === "string" && mode !== undefined ? `Set Brain for ${agentLabelFor(EMPTY_AGENTS, input.agentId)} to ${mode}` : { refused: "Name an agent and a looser Brain mode." };
    }
    if (actionId === "tokens.change" && input.op === "delegate") {
      const asked = { label: String(input.name ?? ""), lifetimeMs: input.lifetimeMs as number, models: input.models as readonly string[] | undefined };
      const refused = delegationRefused(database, asked.label, asked.lifetimeMs, asked.models);
      return refused === undefined ? delegationWords(asked) : { refused };
    }
    if (actionId === "tokens.change") {
      const label = modelDelegations(database).find((made) => made.tokenId === input.tokenId || made.label === input.name)?.label;
      return label === undefined ? { refused: "That delegation is not on this Mac." } : `Revoke the model delegation “${label}”`;
    }
    // The phone door checked the key and the name before it asked.
    if (actionId === "devices.pair_computer") return `Pair your cloud computer “${String(input.name).trim()}”. It gets full reach and replaces the cloud computer paired before`;
    if (typeof input.toolkitId !== "string" || typeof input.on !== "boolean") return { refused: "Name a Toolkit and say on or off." };
    const label = toolkitLabel(database, input.toolkitId);
    if (label === undefined) return { refused: "That Toolkit is not on this Mac." };
    return `${input.on ? "Let" : "Stop letting"} the model behind ${label === "" ? "a deleted Toolkit" : `“${label}”`} approve its own plain changes`;
  };
  /** The change's final answer. A failed change throws, so the device reads its error and Activity keeps nothing. */
  const settled = (answer: CommandResponse): Record<string, unknown> => {
    if (answer.status !== 200) throw new Error(String(body(answer).error ?? `connectd returned HTTP ${answer.status}`));
    return body(answer);
  };
  return {
    name: async (sent) => {
      // A delegation lasts at most an hour, and an hour when the ask names no lifetime or a longer one.
      const asked = sent.actionId === "tokens.change" && sent.input.op === "delegate" ? { ...sent, input: { ...sent.input, lifetimeMs: Math.min(Number(sent.input.lifetimeMs) || HOUR, HOUR) } } : sent;
      const line = await words(asked);
      if (typeof line !== "string") return line;
      const label = asked.actionId === "memory.change" ? MEMORY_LABELS[String(asked.input.op)] ?? LABELS[asked.actionId]! : LABELS[`${asked.actionId} ${String(asked.input.op)}`] ?? LABELS[asked.actionId] ?? asked.actionId;
      return { digest: createHash("sha256").update(JSON.stringify([asked.actionId, asked.operation, asked.input])).digest("hex"), lines: [line], asked, label };
    },
    async run(plan, by) {
      const { actionId, operation, input, who } = plan.asked;
      let result = settled(await asWindow(actionId, operation, input));
      if (actionId === "connections.select_model") {
        // A plan Connect cannot make, or a commit it rejects, is the answer: nothing changed.
        if (result.status !== "ready") return result;
        result = settled(await asWindow(actionId, "commit", { planId: result.planId, planDigest: result.planDigest, decision: "approve" }));
        if (result.status === "rejected") return result;
      }
      noteProgramChange(database, plan.label, plan.lines[0]!, by, undefined, "approved", who);
      projectionChanged(database);
      return result;
    },
    declined(plan, by) {
      noteProgramChange(database, plan.label, plan.lines[0]!, by, undefined, "declined", plan.asked.who);
      projectionChanged(database);
    },
  };
};
