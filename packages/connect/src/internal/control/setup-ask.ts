/*
 * The set up plan a program on this computer asks the Connect window for (browser-access.ts), named
 * and run by Connect itself. The words come from what Connect finds here and from its own records,
 * as Set up on Home finds it; the program sends nothing but whether keys found in the environment
 * may be used. On Approve Connect finds the plan again, and commits only when it is the same plan:
 * each commit's own plan must name only changes the person approved, and an import only the items
 * they saw. Every change that went through is a line in Activity, and an attach names only the Skills it added.
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentPlanSkillV1 } from "../../contracts/types.js";
import type { AgentSummaryV1 } from "../../contracts/agent-types.js";
import { findSetUp, picksOf, runSetUp, type ControlAsk, type SetUpLineV1, type SetUpResultV1 } from "../../contracts/set-up.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { BROWSER_SETUP, type ProgramPlan, type ProgramSetup } from "./browser-access.js";
import { importWords, planWords } from "./browser-ask-words.js";

type Named = ProgramPlan & {
  readonly ids: readonly string[];
  readonly useEnvKeys: boolean;
  /** Each picked line's words, and the plan lines each may commit under. */
  readonly words: ReadonlyMap<string, readonly string[]>;
  readonly allowed: ReadonlySet<string>;
  readonly found: SetUpResultV1;
};

const object = (value: unknown): Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const HERE = process.platform === "darwin" ? "this Mac" : "this computer";
const KIND_LABEL: Readonly<Record<SetUpLineV1["kind"], string>> = { model: BROWSER_SETUP["connections.add"]!, harness: BROWSER_SETUP["agents.attach"]!, server: BROWSER_SETUP["agents.import"]!, skill: BROWSER_SETUP["agents.import"]!, plugin: BROWSER_SETUP["agents.import"]! };

/**
 * `as(window)` answers a control action as the window would, for a read (false) or a commit the person approved (true).
 * `skillsFor` names the Skills an attach gives the harness, as the attach plan will.
 */
export const createSetupAsk = (database: DatabaseSync, as: (window: boolean) => ControlAsk, skillsFor: (agentId: string) => Promise<readonly AgentPlanSkillV1[]>): ProgramSetup<Named> => {
  const name = async (useEnvKeys: boolean): Promise<Named | "nothing_to_set_up" | "cannot_name"> => {
    const read = as(false);
    let product: Readonly<Record<string, unknown>> = {};
    let preview: unknown;
    const found = await findSetUp(async (actionId, operation, input) => {
      const value = await read(actionId, operation, input);
      if (actionId === "product.status") product = object(object(value).product);
      if (actionId === "agents.import_preview") preview = value;
      return value;
    }, { useEnvKeys });
    const picked = found.lines.filter((line) => picksOf(found).has(line.id));
    if (picked.length === 0) return "nothing_to_set_up";
    const items = importWords(object(preview));
    const agents = (object(product.agentAccess).agents ?? []) as readonly AgentSummaryV1[];
    const words = new Map<string, readonly string[]>();
    const allowed = new Set<string>();
    for (const line of picked) {
      if (line.signIn !== undefined) {
        // The person reads whose sign in it borrows; the commit's own plan words are what the guard checks.
        planWords(database, { schema: "ConnectionPlanV1", command: { kind: "add_model", provider: line.signIn.provider, endpoint: line.signIn.endpoint } }).forEach((one) => allowed.add(one));
        words.set(line.id, [`Use your ${line.signIn.harness} sign in for ${line.signIn.provider}`]);
      } else if (line.kind === "harness") {
        const agent = agents.find((one) => one.agentId === line.agentId);
        const skillsToAdd = await skillsFor(line.agentId!);
        const plan = (kind: string) => planWords(database, { schema: "AgentPlanV1", command: { kind, agentId: line.agentId }, skillsToAdd });
        // Set up attaches with tools where the harness takes them and falls back to models only, which gives less, so the person's yes covers both.
        words.set(line.id, plan(agent?.modelCapable === true && agent.toolsCapable !== true ? "attach_model" : "attach"));
        plan("attach_model").forEach((one) => allowed.add(one));
      } else { const one = items.get(line.id); words.set(line.id, one === undefined ? [] : [one]); }
      if ((words.get(line.id) ?? []).length === 0) return "cannot_name";
      words.get(line.id)!.forEach((one) => allowed.add(one));
    }
    const lines = picked.flatMap((line) => words.get(line.id)!);
    const ids = picked.map((line) => line.id);
    return { digest: createHash("sha256").update(JSON.stringify([ids, lines, [...allowed].sort()])).digest("hex"), lines, ids, useEnvKeys, words, allowed, found };
  };

  const run = async (approved: Named): Promise<unknown> => {
    const now = await name(approved.useEnvKeys);
    if (typeof now === "string" || now.digest !== approved.digest) return "changed";
    const commit = as(true);
    const prepared = new Map<string, readonly string[]>();
    const commands = new Map<string, unknown>();
    // What each attach that went through did, by harness: the attach and only the Skills it really added.
    const attached = new Map<string, readonly string[]>();
    const left = { status: "rejected", reason: "owner_denied", detail: "This change was not in what you approved, so Connect left it. Run the command again." };
    const guarded: ControlAsk = async (actionId, operation, input) => {
      if (operation === "commit" && actionId === "agents.import" && !(Array.isArray(input.itemIds) && input.itemIds.every((itemId) => approved.ids.includes(String(itemId))))) throw new Error(left.detail);
      const named = prepared.get(String(input.planId)) ?? [];
      if (operation === "commit" && actionId !== "agents.import" && (named.length === 0 || !named.every((line) => approved.allowed.has(line)))) return left;
      const value = await commit(actionId, operation, input);
      const plan = object(value);
      if (operation === "prepare" && plan.status === "ready" && typeof plan.planId === "string") { prepared.set(plan.planId, planWords(database, plan)); commands.set(plan.planId, plan.command); }
      const command = object(commands.get(String(input.planId)));
      if (operation === "commit" && plan.schema === "AgentResultV1" && plan.status === "applied" && typeof command.agentId === "string") {
        const added = (Array.isArray(plan.skillsAdded) ? plan.skillsAdded : []).filter((skill) => object(skill).status === "added");
        attached.set(command.agentId, planWords(database, { schema: "AgentPlanV1", command, skillsToAdd: added }));
      }
      return value;
    };
    const result = await runSetUp(guarded, now.found, new Set(approved.ids));
    const at = new Date().toISOString();
    const note = `Asked by a program on ${HERE}, approved by you in the app`;
    for (const line of result.lines.filter((one) => one.state === "done" && approved.words.has(one.id))) {
      for (const words of line.kind === "harness" ? attached.get(line.agentId!) ?? [] : approved.words.get(line.id)!) {
        database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('program', 'browser_change', ?, 'person', ?, ?)")
          .run(JSON.stringify(KIND_LABEL[line.kind]), `${words.slice(0, 200)}. ${note}`, at);
      }
      console.log(`Setup change: ${line.kind}, asked by a program on ${HERE}, approved in the app`);
    }
    projectionChanged(database);
    return result;
  };
  return { name, run };
};
