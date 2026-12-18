/* One press set up: find what this computer already has, then bring it all into Connect.
   The Home card and `enclavis-connect setup` both run these two functions, so they cannot drift.
   Every step goes through the same guarded control actions a person's own press uses:
   a step that needs the Connect window or Touch ID comes back as needs_person, never as done. */
import { commandLine, hostOf, shortCommandLine, type AgentImportItemV1, type AgentImportNamedV1, type AgentImportPreviewV1, type AgentImportResultV1 } from "./agent-imports.js";
import type { AgentSummaryV1 } from "./agent-types.js";
import { borrowedSentence, foundSignInLine } from "./harness-sign-in-policy.js";
import type { HarnessSignInV1 } from "./types.js";

export type ControlAsk = (actionId: string, operation: "query" | "prepare" | "commit", input: Record<string, unknown>) => Promise<unknown>;
export type SetUpStateV1 = "todo" | "working" | "done" | "skipped" | "needs_person" | "failed";
/** What the person does next: give a yes in the window, add a model, fix the cause the line names, or Allow a harness its Enclavis models. */
export type SetUpNeedV1 = "window" | "model" | "fix" | "allow";
export interface SetUpLineV1 {
  readonly id: string;
  readonly kind: "model" | "harness" | "server" | "skill" | "plugin";
  readonly label: string;
  readonly note?: string;
  /** The whole of what a short note cuts, such as the full command a tool server runs. */
  readonly detail?: string;
  /** Found but left out unless the person picks it. Keys from the environment start here. */
  readonly off?: true;
  /** Why this line is off until the person picks it: it runs code or gets prompts from a source only they can judge. */
  readonly heldBack?: string;
  readonly agentId?: string;
  /** A plan sign in a harness here holds, which this line adds as a model source. Never the token. */
  readonly signIn?: HarnessSignInV1;
  readonly state: SetUpStateV1;
  readonly said?: string;
  readonly reason?: string;
  readonly need?: SetUpNeedV1;
  /** The Skills an attach named but did not add, each with Connect's reason. */
  readonly skillsNotAdded?: readonly SetUpSkillNotAddedV1[];
}
export interface SetUpSkillNotAddedV1 { readonly label: string; readonly why: string }
export interface SetUpResultV1 {
  readonly schema: "SetUpResultV1";
  readonly lines: readonly SetUpLineV1[];
  /** No model is in Connect and none is on the way. */
  readonly needsModel: boolean;
  /** How many lines this run set up. Zero on a second run. */
  readonly changed: number;
}
export interface AgentChangeV1 { readonly state: "done" | "pending" | "needs_person" | "failed"; readonly modelUntested?: true; readonly said?: string; readonly reason?: string; readonly need?: SetUpNeedV1; readonly url?: string; readonly skillsNotAdded?: readonly SetUpSkillNotAddedV1[]; /** The keychain state that stopped the change, when it did. */ readonly keychain?: string; /** Attached for models only, because the keychain stopped its tools. */ readonly toolsNeedKeychain?: true }

const object = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const DONE = ["applied", "acquired", "updated"];
const REPLAN = ["plan_expired", "generation_conflict", "invalid_confirmation"];
const WORDS: Readonly<Record<string, readonly [string, SetUpNeedV1]>> = {
  model_not_configured: ["Add a model first. Then set up again.", "model"],
  model_selection_required: ["Choose the model this harness uses.", "fix"],
  tools_not_configured: ["Add a connection first, so this harness has tools to use.", "fix"],
  conflict: ["Connect is still checking this harness. Try again in a moment.", "fix"],
  connect_window_required: ["This needs your yes in the Connect window.", "window"],
  approval_needs_touch_id: ["This needs your yes with Touch ID in the Connect window.", "window"],
  already_connected: ["This plan already has a sign in in Connect.", "fix"],
};
/* An import names its refusal by code; a sentence from the core passes as it is. */
const importSaid = (line: SetUpLineV1, reason: string): string => reason === "source_changed" ? "It changed after Connect found it, so it was not added. Set up again."
  : reason === "conflict" && line.kind === "skill" ? "Attach a harness that can use skills first."
  : reason === "verification_failed" && line.kind === "model" ? "Connect could not make a test call to this provider. Check the key and the network."
    : reason === "verification_failed" ? "Connect could not start this tool server. Check that it runs on this computer."
      : reason === "conflict" ? "Something else is changing this. Wait a moment."
        : /^[a-z_]+$/.test(reason) ? "Connect could not add this by itself. Open it in Connect to see why." : reason;
const refusal = (value: Record<string, unknown> | undefined, reason: string): AgentChangeV1 => {
  const own = text(value?.cause) ? [value!.cause, value!.fix].filter(text).join(" ") : text(value?.detail);
  return { state: "needs_person", reason, said: own ?? WORDS[reason]?.[0] ?? "Connect could not do this by itself. Open it in Connect to see why.", need: WORDS[reason]?.[1] ?? "fix" };
};
/* A refusal that only the person can answer is not a failure; one with no answer is. */
const thrown = (error: unknown): AgentChangeV1 => {
  const said = `${String(object(error)?.code ?? "")} ${error instanceof Error ? error.message : String(error)}`;
  const gate = ["connect_window_required", "approval_needs_touch_id"].find((code) => said.includes(code));
  if (gate !== undefined) return { state: "needs_person", reason: gate, said: WORDS[gate]![0], need: WORDS[gate]![1] };
  return { state: "failed", reason: "unanswered", said: error instanceof Error && error.message ? error.message : "Connect did not answer. Start Connect, then try again." };
};

/** One change, prepared and approved the way the window approves it. A plan that ran out is made once more. */
const planned = async (ask: ControlAsk, actionId: string, input: Record<string, unknown>): Promise<AgentChangeV1> => {
  try {
    for (let attempt = 0; ; attempt += 1) {
      const plan = object(await ask(actionId, "prepare", input));
      if (plan?.status !== "ready" || !text(plan.planId) || !text(plan.planDigest)) return refusal(plan, text(plan?.reason) ?? "invalid_plan");
      const result = object(await ask(actionId, "commit", { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" }));
      const status = text(result?.status) ?? "";
      if (DONE.includes(status)) {
        const missed = (Array.isArray(result?.skillsAdded) ? result.skillsAdded : []).map(object).filter((skill) => skill?.status === "not_added")
          .map((skill): SetUpSkillNotAddedV1 => ({ label: text(skill!.label) ?? "A Skill", why: text(skill!.detail) ?? "Connect did not say why." }));
        return { state: "done", ...(object(result?.verification)?.modelCanary === "not_configured" ? { modelUntested: true as const } : {}), ...(missed.length ? { skillsNotAdded: missed } : {}) };
      }
      if (status === "vendor_acquisition_pending") return { state: "pending", url: text(result?.vendorJourneyUrl), said: text(result?.detection) ?? "Finish the install in your browser, then come back to Connect." };
      const reason = text(result?.reason) ?? status;
      if (REPLAN.includes(reason) && attempt === 0) continue;
      if (reason === "owner_denied" || WORDS[reason]) return refusal(result, reason);
      return { state: "failed", reason, ...(text(result?.keychain) ? { keychain: text(result?.keychain) } : {}), said: text(result?.detail) ?? (status === "rolled_back" ? "The test after attaching failed, so Connect put the harness back as it was." : "Connect could not finish this. Try again.") };
    }
  } catch (error) { return thrown(error); }
};
export const changeAgent = (ask: ControlAsk, kind: "attach" | "attach_model" | "acquire", agentId: string): Promise<AgentChangeV1> => planned(ask, "agents.attach", { kind, agentId });
/** Adds a plan sign in a harness holds as a model source, the way Use on the Models page does. Connect keeps where it is, never the token. */
export const addFoundSignIn = (ask: ControlAsk, item: HarnessSignInV1): Promise<AgentChangeV1> =>
  planned(ask, "connections.add", { kind: "add_model", authorityId: "local", provider: item.provider, endpoint: item.endpoint, credential: { kind: "harness_sign_in", source: item.source } });

/* Model and tools when the harness takes both; model only when it has no tools yet to take,
   or when only a missing keychain stops its tools. A locked keychain is unlocked, so it stays a refusal,
   and so does a models only attach that needs the keychain too. */
const attachHarness = async (ask: ControlAsk, agent: Pick<AgentSummaryV1, "agentId" | "modelCapable" | "toolsCapable">): Promise<AgentChangeV1> => {
  const first = await changeAgent(ask, agent.modelCapable && !agent.toolsCapable ? "attach_model" : "attach", agent.agentId);
  if (!agent.modelCapable || !agent.toolsCapable) return first;
  if (first.reason === "tools_not_configured" || first.reason === "tools_not_eligible") return changeAgent(ask, "attach_model", agent.agentId);
  if (first.keychain !== "missing") return first;
  const models = await changeAgent(ask, "attach_model", agent.agentId);
  return models.state === "done" ? { ...models, toolsNeedKeychain: true } : first;
};

/* The note is the tile's short sub line; the detail is the whole line, where the note is a short form of it. */
const itemLine = (item: AgentImportItemV1, useEnvKeys: boolean): SetUpLineV1 => {
  const models = item.models ?? [];
  const [note, detail] = item.askFirst ? ["Key found", `Key found: ${item.settingNames.join(", ")}`]
    : item.transport === "stdio" ? [`Runs ${shortCommandLine(item)}`, `Runs ${commandLine(item)}${item.note === undefined ? "" : `. ${item.note}`}`]
      : item.kind === "model" && item.heldBack !== undefined ? [`At ${hostOf(item.url)}`]
        : models.length > 1 ? [`${models.length} models`, models.join(", ")]
          : models.length ? [models[0]]
            : item.agents.length > 1 ? [`From ${item.agents.length} harnesses`, `From ${item.agents.join(", ")}`]
              : item.agents.length ? [`From ${item.agents[0]}`] : [];
  const base = { id: item.itemId, kind: item.kind, label: item.label, ...(note === undefined ? {} : { note }), ...(detail === undefined ? {} : { detail }) };
  if (item.status === "imported") return { ...base, state: "skipped", said: "Already in Connect." };
  if (item.status === "unsupported") return { ...base, state: "skipped", said: item.reason ?? "Connect cannot take this one." };
  return { ...base, state: "todo", ...(item.askFirst && !useEnvKeys || item.heldBack !== undefined ? { off: true as const } : {}), ...(item.heldBack === undefined ? {} : { heldBack: item.heldBack }) };
};

/** What this computer has, as lines to set up. Nothing changes. */
export const findSetUp = async (ask: ControlAsk, { useEnvKeys = false }: { readonly useEnvKeys?: boolean } = {}): Promise<SetUpResultV1> => {
  // Preview probes installed apps. Read their settled versions after that scan,
  // so the first look after installation includes the new app in this plan.
  const preview = await ask("agents.import_preview", "query", {}) as AgentImportPreviewV1;
  const product = object(object(await ask("product.status", "query", {}))?.product);
  const agents = (object(product?.agentAccess)?.agents ?? []) as readonly AgentSummaryV1[];
  const models = (object(product?.connections)?.models ?? []) as readonly { readonly provider?: unknown }[];
  /* The same waiting search the attach takes, so setup and the attach agree. The status snapshot never waits on Enclavis, so just after sign in it can show no models. */
  const hosted = models.length === 0 && ((object(await ask("catalogue.search", "query", { resourceKind: "model" }).catch(() => undefined))?.items ?? []) as readonly { readonly address?: { readonly authorityId?: unknown } }[]).some((model) => model.address?.authorityId === "enclavis");
  /* One source per provider: one already in Connect wins, then a harness's sign in, then a key from the environment.
     A sign in the harness file says has run out is not offered: Connect refuses it, so it waits for the person. */
  const signIns = ((object(product?.connections)?.harnessSignIns ?? []) as readonly HarnessSignInV1[]).filter((item) => !models.some((model) => model.provider === item.provider))
    .map((item): SetUpLineV1 => ({ id: `sign-in:${item.source}`, kind: "model", label: `Use the sign in from ${item.harness}`, signIn: item,
      ...item.expired ? { note: "Sign in ran out.", state: "needs_person", need: "fix", said: borrowedSentence(item.harness, "expired") } : { note: `${item.plan}${item.planLabel ? ` ${item.planLabel[0]!.toUpperCase()}${item.planLabel.slice(1)}` : ""} plan`, detail: foundSignInLine(item), state: "todo", ...(item.ticked ? {} : { off: true as const }) } }));
  const items = (preview.items ?? []).filter((item) => !(item.kind === "model" && item.status === "new" && signIns.some((line) => line.signIn!.provider === item.label))).map((item) => itemLine(item, useEnvKeys));
  /* With no model of its own to add, a harness attaches to the Enclavis models, which wait for the owner's Allow. */
  const hostedOnly = models.length === 0 && hosted && ![...signIns, ...items].some((line) => line.kind === "model" && line.state === "todo" && !line.off);
  const harnesses = agents.filter((agent) => agent.installed && !agent.detecting && agent.supported !== false && agent.certified === true && agent.attachmentKind !== "external_mcp_client" && agent.attachmentKind !== "enclavis_chat" && !agent.needsDetach)
    .map((agent): SetUpLineV1 => ({ id: `harness:${agent.agentId}`, kind: "harness", label: agent.displayName, agentId: agent.agentId,
      ...!agent.attached ? { state: "todo", ...hostedOnly && agent.modelCapable !== false ? { need: "allow" as const } : {} }
        : agent.enclavisModels === "waiting" ? { state: "skipped", said: "Already attached. Allow it in Connect to use your Enclavis models.", need: "allow" as const }
        : agent.enclavisModels === "failed" ? { state: "skipped", said: "Already attached. Its test with your Enclavis models failed, so it cannot run yet. Connect tests again when it next connects to Enclavis." }
        : { state: "skipped", said: "Already attached." } }));
  const order = ["model", "harness", "server", "skill", "plugin"];
  const lines = [...signIns, ...harnesses, ...items].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return { schema: "SetUpResultV1", lines, needsModel: models.length === 0 && !hosted && !lines.some((line) => line.kind === "model" && line.state === "todo" && !line.off), changed: 0 };
};

/** What Set up takes when the person picks nothing by hand: every new line that is not held back. */
export const picksOf = (found: SetUpResultV1): Set<string> => new Set(found.lines.filter((line) => line.state === "todo" && !line.off).map((line) => line.id));

/** Sets up every picked line: found sign ins, then models and tool servers, then every harness at once with its test, then skills, which need an attached harness. */
export const runSetUp = async (ask: ControlAsk, found: SetUpResultV1, picked: ReadonlySet<string> = picksOf(found), onLine: (line: SetUpLineV1) => void = () => {}): Promise<SetUpResultV1> => {
  const lines = new Map(found.lines.map((line) => [line.id, line]));
  const put = (line: SetUpLineV1) => { lines.set(line.id, line); onLine(line); };
  const settle = (line: SetUpLineV1, change: AgentChangeV1) => put({ ...line, state: change.state === "pending" ? "needs_person" : change.state, ...(change.said ? { said: change.said } : {}), ...(change.reason ? { reason: change.reason } : {}), need: change.state === "pending" ? "fix" : change.need, ...(change.skillsNotAdded ? { skillsNotAdded: change.skillsNotAdded } : {}) });
  const todo = (kinds: readonly string[]) => [...lines.values()].filter((line) => line.state !== "done" && line.state !== "skipped" && picked.has(line.id) && kinds.includes(line.kind));
  const bring = async (kinds: readonly string[]) => {
    const batch = todo(kinds).filter((line) => line.signIn === undefined);
    for (let at = 0; at < batch.length; at += 256) {
      const part = batch.slice(at, at + 256);
      part.forEach((line) => put({ ...line, state: "working" }));
      try {
        const result = await ask("agents.import", "commit", { itemIds: part.map((line) => line.id) }) as AgentImportResultV1;
        // By item id only: two items can share a label, and a line the answer does not name was not added.
        const named = (list: readonly AgentImportNamedV1[] | undefined, line: SetUpLineV1) => list?.some((one) => one.itemId === line.id) === true;
        for (const line of part) {
          if (named(result.imported, line)) put({ ...line, state: "done", said: "Added." });
          else if (named(result.skipped, line)) put({ ...line, state: "skipped", said: "Already in Connect." });
          else { const reason = result.failed?.find((miss) => miss.itemId === line.id)?.reason ?? "source_changed"; settle(line, { state: "needs_person", reason, said: importSaid(line, reason), need: "fix" }); }
        }
      } catch (error) { part.forEach((line) => settle(line, thrown(error))); }
    }
  };
  /* One at a time, as Use does, since each add plans against the connections the last one changed. */
  for (const line of todo(["model"]).filter((one) => one.signIn !== undefined)) {
    put({ ...line, state: "working" });
    const change = await addFoundSignIn(ask, line.signIn!);
    settle(line, change.state === "done" ? { state: "done", said: "Added." } : change);
  }
  await bring(["model", "server"]);
  /* The models just added change what each harness can take, so the harness facts are read again here. */
  const status = todo(["harness"]).length ? object(object(await ask("product.status", "query", {}).catch(() => undefined))?.product) : undefined;
  const agents = (object(status?.agentAccess)?.agents ?? []) as readonly AgentSummaryV1[];
  await Promise.all(todo(["harness"]).map(async (line) => {
    put({ ...line, state: "working" });
    const agent = agents.find((one) => one.agentId === line.agentId) ?? { agentId: line.agentId!, modelCapable: true, toolsCapable: true };
    const change = await attachHarness(ask, agent);
    /* A harness that takes models but had none tested was attached to an Enclavis model, which waits for Allow. */
    const allow = change.modelUntested === true && agent.modelCapable;
    const done = change.toolsNeedKeychain ? `Attached for models.${allow ? " Allow it in Connect to use your Enclavis models." : ""} ${line.label} needs a keychain for Connect's tools.` : allow ? "Attached. Allow it in Connect to use your Enclavis models." : "Attached and tested.";
    settle(line, change.state === "done" ? { ...change, said: done, ...allow ? { need: "allow" as const } : {} } : change);
  }));
  await bring(["skill", "plugin"]);
  const all = [...lines.values()];
  const changed = all.filter((line) => line.state === "done").length;
  return { schema: "SetUpResultV1", lines: all, changed, needsModel: found.needsModel && !all.some((line) => line.kind === "model" && line.state === "done") };
};
