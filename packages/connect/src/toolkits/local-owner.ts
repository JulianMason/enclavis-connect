import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import { defaultToolkitId, financialToolkitId, type OwnerConfirmationV1, type ReadyToolkitPlanV1, type ToolkitCapabilityV1, type ToolkitCommandV1, type ToolkitGenerationV1, type ToolkitPlanV1, type ToolkitQueryV1, type ToolkitResultV1, type ToolkitRuleV1, type ToolkitSnapshotV1 } from "../contracts/types.js";
import type { Toolkits } from "./index.js";
import { createPlanSupersede } from "../internal/plan-supersede.js";
import { createPlanLifecycle } from "../internal/plan-lifecycle.js";
const ttlMs = 5 * 60 * 1000;
const slugPattern = /^[a-z][a-z0-9-]{0,127}$/;
const identifierPattern = /^[A-Za-z0-9_-]{1,128}$/;
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
interface Row { readonly toolkit_id: string; readonly generation: number; readonly slug: string; readonly label: string; readonly default_action: ToolkitGenerationV1["defaultAction"]; readonly capabilities_json: string; readonly rules_json: string; readonly lifecycle_state: ToolkitGenerationV1["lifecycleState"]; readonly plan_id: string; readonly plan_digest: string; }
interface Pending { readonly plan: ReadyToolkitPlanV1; readonly planDigest: string; readonly toolkitId: string; readonly expectedDigest: string; readonly expiresAt: number; }
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const action = (value: unknown): value is ToolkitGenerationV1["defaultAction"] => value === "allow" || value === "require_approval" || value === "block";
const capability = (value: unknown): value is ToolkitCapabilityV1 => value === "financial";
const validRule = (input: unknown): input is ToolkitRuleV1 => {
  if (!record(input) || typeof input.position !== "number" || !Number.isSafeInteger(input.position) || input.position < 0 || typeof input.ruleId !== "string" || !identifierPattern.test(input.ruleId) || !action(input.action) || !record(input.selector) || input.selector.schema !== "ToolkitSelectorV1") return false;
  const selector = input.selector;
  if (selector.authorityId !== undefined && selector.authorityId !== "local" && selector.authorityId !== "enclavis") return false;
  if (selector.connectionId !== undefined && (typeof selector.connectionId !== "string" || !identifierPattern.test(selector.connectionId))) return false;
  if (selector.resourceKind !== undefined && selector.resourceKind !== "tool") return false;
  if (selector.operationKey === undefined) return true;
  return record(selector.operationKey) && typeof selector.operationKey.value === "string" && selector.operationKey.value.length > 0 && selector.operationKey.value.length <= 512 && (selector.operationKey.kind === "exact" || selector.operationKey.kind === "prefix");
};
const validCommand = (input: unknown): input is ToolkitCommandV1 => {
  if (!record(input) || typeof input.kind !== "string") return false;
  if (input.kind === "delete") return typeof input.toolkitId === "string" && identifierPattern.test(input.toolkitId) && typeof input.generation === "number" && Number.isSafeInteger(input.generation) && input.generation > 0;
  if (input.kind !== "create" && input.kind !== "update") return false;
  if (typeof input.slug !== "string" || !slugPattern.test(input.slug) || typeof input.label !== "string" || input.label.length === 0 || input.label.length > 128 || !action(input.defaultAction) || !Array.isArray(input.capabilities) || !input.capabilities.every(capability) || new Set(input.capabilities).size !== input.capabilities.length || !Array.isArray(input.rules) || input.rules.length > 256 || !input.rules.every(validRule) || new Set(input.rules.map((rule) => rule.ruleId)).size !== input.rules.length) return false;
  return input.kind === "create" || typeof input.toolkitId === "string" && identifierPattern.test(input.toolkitId) && typeof input.generation === "number" && Number.isSafeInteger(input.generation) && input.generation > 0;
};
const generation = (row: Row): ToolkitGenerationV1 => { let rules: unknown; let capabilities: unknown; try { rules = JSON.parse(row.rules_json); capabilities = JSON.parse(row.capabilities_json); } catch { throw new Error("Stored Toolkit state is invalid JSON"); } if (!Array.isArray(rules) || !rules.every((rule) => validRule(rule)) || !Array.isArray(capabilities) || !capabilities.every(capability) || new Set(capabilities).size !== capabilities.length) throw new Error("Stored Toolkit state is invalid"); return { schema: "ToolkitGenerationV1", toolkitId: row.toolkit_id, generation: Number(row.generation), slug: row.slug, label: row.label, defaultAction: row.default_action, capabilities, rules, lifecycleState: row.lifecycle_state }; };
const currentRows = (database: DatabaseSync): readonly Row[] => database.prepare("SELECT toolkit_id, generation, slug, label, default_action, capabilities_json, rules_json, lifecycle_state, plan_id, plan_digest FROM toolkit_generations WHERE (toolkit_id, generation) IN (SELECT toolkit_id, MAX(generation) FROM toolkit_generations GROUP BY toolkit_id) ORDER BY slug, toolkit_id").all() as unknown as Row[];
const findCurrent = (database: DatabaseSync, toolkitId: string): Row | undefined => currentRows(database).find((row) => row.toolkit_id === toolkitId);
export const currentToolkit = (database: DatabaseSync, toolkitId: string): ToolkitGenerationV1 | undefined => { const found = findCurrent(database, toolkitId); return found === undefined ? undefined : generation(found); };
const currentDigest = (database: DatabaseSync): string => digest(currentRows(database).map((row) => [row.toolkit_id, row.generation, row.slug, row.label, row.default_action, row.capabilities_json, row.rules_json, row.lifecycle_state]));
const hasLiveAttachment = (database: DatabaseSync, toolkitId: string): boolean => database.prepare("SELECT 1 AS attached FROM attachments WHERE toolkit_id = ? AND lifecycle_state <> 'detached' LIMIT 1").get(toolkitId) !== undefined;
const ensureBuiltInToolkits = (database: DatabaseSync, at: string): void => {
  database.prepare("INSERT OR IGNORE INTO toolkit_generations (toolkit_id, generation, slug, label, default_action, rules_json, lifecycle_state, plan_id, plan_digest, created_at, capabilities_json) VALUES (?, 1, 'default', 'Default', 'allow', '[]', 'active', 'builtin-default-v1', ?, ?, '[]')").run(defaultToolkitId, digest({ schema: "BuiltinDefaultToolkitV1", version: 2 }), at);
  // This does not attach itself to any agent. Selecting it is the explicit
  // local grant that reveals tools marked `requiredCapability: financial`.
  database.prepare("INSERT OR IGNORE INTO toolkit_generations (toolkit_id, generation, slug, label, default_action, rules_json, lifecycle_state, plan_id, plan_digest, created_at, capabilities_json) VALUES (?, 1, 'financial', 'Financial Toolkit', 'require_approval', '[]', 'active', 'builtin-financial-v1', ?, ?, '[\"financial\"]')").run(financialToolkitId, digest({ schema: "BuiltinFinancialToolkitV1", version: 1 }), at);
};
export const createLocalToolkits = ({ database, now = () => new Date(), newId = randomUUID }: { readonly database: DatabaseSync; readonly now?: () => Date; readonly newId?: () => string }): Toolkits => {
  ensureBuiltInToolkits(database, now().toISOString());
  const refused = (planId: string, reason: Extract<ToolkitResultV1, { status: "rejected" }>["reason"]): ToolkitResultV1 => ({ schema: "ToolkitResultV1", status: "rejected", planId, reason });
  // The generation a plan wrote answers for it across a restart; one with another digest under this plan is not this change.
  const durable = (planId: string, planDigest: string): ToolkitResultV1 | undefined => {
    const existing = database.prepare("SELECT toolkit_id, generation, lifecycle_state, plan_digest FROM toolkit_generations WHERE plan_id = ?").get(planId) as { toolkit_id?: string; generation?: number; lifecycle_state?: ToolkitGenerationV1["lifecycleState"]; plan_digest?: string } | undefined;
    if (existing === undefined) return undefined;
    return existing.plan_digest === planDigest && existing.toolkit_id !== undefined && existing.generation !== undefined && existing.lifecycle_state !== undefined ? { schema: "ToolkitResultV1", status: "applied", planId, toolkitId: existing.toolkit_id, generation: Number(existing.generation), lifecycleState: existing.lifecycle_state } : refused(planId, "invalid_confirmation");
  };
  const plans = createPlanLifecycle<Pending, ToolkitResultV1>({ failed: (planId) => refused(planId, "apply_failed"), durable });
  const closePlan = (planId: string): void => plans.close(planId, refused(planId, "plan_expired"));
  const dropExpired = (): void => { for (const [planId, held] of plans.plans()) if (held.expiresAt < now().getTime()) closePlan(planId); }; setInterval(dropExpired, 30_000).unref();
  const supersede = createPlanSupersede((planId) => (plans.plan(planId)?.expiresAt ?? 0) >= now().getTime(), closePlan);
  return {
    snapshot: async (query: ToolkitQueryV1): Promise<ToolkitSnapshotV1> => { const rows = currentRows(database).map(generation).filter((item) => (query.toolkitId === undefined || item.toolkitId === query.toolkitId) && (query.includeTombstoned === true || item.lifecycleState === "active")); return { schema: "ToolkitSnapshotV1", toolkits: rows.map(({ toolkitId, slug, label, generation: version, defaultAction, capabilities, rules, lifecycleState }) => ({ toolkitId, slug, label, generation: version, defaultAction, capabilities, rules, lifecycleState })) }; },
    prepare: async (command, session): Promise<ToolkitPlanV1> => { dropExpired(); const holdNewest = supersede.claim(); const planId = newId(); const changesDefaultCapabilities = command.kind === "update" && command.toolkitId === defaultToolkitId && command.capabilities.length !== 0; const changesFinancialCapabilities = command.kind === "update" && command.toolkitId === financialToolkitId && (command.capabilities.length !== 1 || command.capabilities[0] !== "financial"); const removesBuiltIn = command.kind === "delete" && (command.toolkitId === defaultToolkitId || command.toolkitId === financialToolkitId); if (!validCommand(command) || changesDefaultCapabilities || changesFinancialCapabilities || removesBuiltIn) return { schema: "ToolkitPlanV1", planId, status: "rejected", reason: "invalid_command" }; const current = command.kind === "create" ? undefined : findCurrent(database, command.toolkitId); if (command.kind === "create" ? currentRows(database).some((row) => row.slug === command.slug && row.lifecycle_state === "active") : current === undefined || current.lifecycle_state !== "active" || current.generation !== command.generation) return { schema: "ToolkitPlanV1", planId, status: "rejected", reason: "conflict" }; if (command.kind === "delete" && hasLiveAttachment(database, command.toolkitId)) return { schema: "ToolkitPlanV1", planId, status: "rejected", reason: "attached" }; const toolkitId = command.kind === "create" ? newId() : command.toolkitId; const planDigest = digest({ command, toolkitId, source: currentDigest(database) }); const expiresAt = new Date(now().getTime() + ttlMs).toISOString(); const plan: ReadyToolkitPlanV1 = { schema: "ToolkitPlanV1", planId, status: "ready", command, planDigest, expiresAt }; plans.open(planId, { plan, planDigest, toolkitId, expectedDigest: currentDigest(database), expiresAt: now().getTime() + ttlMs }); holdNewest(session, command.kind === "create" ? ["slug", command.slug] : ["toolkit", command.toolkitId], planId); return plan; },
    apply: async (planId: string, confirmation: OwnerConfirmationV1): Promise<ToolkitResultV1> => {
      const refuse = (reason: Extract<ToolkitResultV1, { status: "rejected" }>["reason"]): ToolkitResultV1 => refused(planId, reason);
      if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId) return refuse("invalid_confirmation");
      const already = await plans.answered(planId, confirmation);
      if (already !== undefined) return already;
      const open = plans.plan(planId);
      if (open === undefined) return refuse("invalid_confirmation");
      if (now().getTime() > open.expiresAt) { closePlan(planId); return refuse("plan_expired"); }
      // From here every answer ends the plan, so a confirmation sent again is told the same thing and never applies later.
      return await plans.take(planId, (held) => held.planDigest === confirmation.planDigest, (held) => {
        if (confirmation.decision === "deny") return refuse("owner_denied");
        if (currentDigest(database) !== held.expectedDigest) return refuse("generation_conflict");
        const command = held.plan.command; const previous = command.kind === "create" ? undefined : findCurrent(database, command.toolkitId);
        if (command.kind !== "create" && (previous === undefined || previous.generation !== command.generation || previous.lifecycle_state !== "active")) return refuse("generation_conflict");
        if (command.kind === "delete" && hasLiveAttachment(database, command.toolkitId)) return refuse("attached");
        const nextGeneration = previous === undefined ? 1 : previous.generation + 1;
        const result = command.kind === "delete" ? { slug: previous!.slug, label: previous!.label, defaultAction: previous!.default_action, capabilities: [] as readonly ToolkitCapabilityV1[], rules: [] as readonly ToolkitRuleV1[], lifecycleState: "tombstoned" as const } : { slug: command.slug, label: command.label, defaultAction: command.defaultAction, capabilities: command.capabilities, rules: command.rules, lifecycleState: "active" as const };
        try { database.prepare("INSERT INTO toolkit_generations (toolkit_id, generation, slug, label, default_action, rules_json, lifecycle_state, plan_id, plan_digest, created_at, capabilities_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(held.toolkitId, nextGeneration, result.slug, result.label, result.defaultAction, JSON.stringify(result.rules), result.lifecycleState, planId, held.planDigest, now().toISOString(), JSON.stringify(result.capabilities)); } catch { return refuse("apply_failed"); }
        return { schema: "ToolkitResultV1", status: "applied", planId, toolkitId: held.toolkitId, generation: nextGeneration, lifecycleState: result.lifecycleState };
      }) ?? refuse("invalid_confirmation");
    },
  };
};
