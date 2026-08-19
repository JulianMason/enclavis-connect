import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { EMPTY_AGENTS } from "../contracts/empty.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { AgentAccess } from "./index.js";
import type {
  AgentCommandV1,
  AgentPlanV1,
  AgentQueryV1,
  AgentResultV1,
  AgentSnapshotV1,
  AgentSummaryV1,
  OwnerConfirmationV1,
  PlanRejectReasonV1,
  ResultRejectReasonV1,
} from "../contracts/types.js";
import type { AgentAdapter, AgentInstallationV1, ConnectSurfaceV1 } from "../internal/agents/agent-adapter.js";
import type { CanaryWitness } from "../internal/agents/canary-witness.js";
import type { GrantRegister } from "../internal/agents/grants.js";
import {
  findAttachmentByPlan,
  findLiveAttachment,
  insertStagedAttachment,
  liveAttachments,
  nextAttachmentGeneration,
  releaseAttachment,
  settleStagedAttachment,
  stagedAttachments,
  type AttachmentRow,
  type CanaryOutcomeV1,
} from "../internal/persistence/attachment-store.js";
import { listCatalogueModels } from "../internal/persistence/model-connection-store.js";
import { listCatalogueTools } from "../internal/persistence/tool-connection-store.js";

/**
 * The one attachment transition.
 *
 * Every supported agent goes through exactly this path: find the binary and the
 * file it reads, take the exact bytes that are there, show the owner only the
 * lines Connect would add, and stop. Nothing is written until the owner
 * approves. After approval the durable record is written first, then the file,
 * then the agent's own binary is run twice: once for a model and once for a
 * tool. The attachment becomes real only when this daemon saw both of those
 * calls arrive. Otherwise the file goes back exactly as it was found.
 *
 * An adapter supplies format and version knowledge. It never decides any of
 * this.
 */
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/**
 * The digest of a configuration source.
 *
 * A file that does not exist and an empty file are different states, and an
 * adapter treats them differently, so they cannot share a digest.
 */
const sourceDigest = (source: string | undefined): string => digest(source === undefined ? "absent" : `present:${source}`);

const planTimeToLiveMs = 5 * 60 * 1000;
const confirmationSkewMs = 60 * 1000;
const sweepIntervalMs = 30 * 1000;
/** The longest a canary may take. An agent that has not called by now is not attached. */
const canaryBudgetMs = 60 * 1000;
/** The largest configuration file Connect will take responsibility for putting back. */
const longestRestorableSource = 1024 * 1024;
const tokenEnvName = "ENCLAVIS_CONNECT_TOKEN";

/** Elapsed time no clock change can move. A plan's five minutes are five real minutes. */
const elapsedMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

/** Everything a plan says, before it is given an identity and a life. */
interface PreparedPlan {
  readonly command: AgentCommandV1;
  readonly installation: AgentInstallationV1;
  readonly expectedGeneration: number;
  readonly expectedSourceDigest: string;
  /** The bytes to write when the owner approves. Nothing means remove the file. */
  readonly bytes: string | undefined;
  /** The bytes that are there now, kept so a rollback restores what was found. */
  readonly restoreBytes: string | undefined;
  /** Connect-owned changes only, in the words the owner is shown. */
  readonly changes: readonly string[];
}

interface PendingPlan extends PreparedPlan {
  readonly planId: string;
  readonly planDigest: string;
  readonly deadlineMs: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface LocalAgentAccessOptions {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly grants: GrantRegister;
  readonly witness: CanaryWitness;
  /** The address this daemon serves agents on, known only once it is listening. */
  readonly modelOrigin: () => string;
  readonly verifyDatabaseIdentity?: () => void;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const rejectedPlan = (planId: string, reason: PlanRejectReasonV1): AgentPlanV1 => ({ schema: "AgentPlanV1", planId, status: "rejected", reason });
const rejectedResult = (planId: string, reason: ResultRejectReasonV1): AgentResultV1 => ({ schema: "AgentResultV1", planId, status: "rejected", reason });

/** Which canary failed, said the way the owner is told. */
const rollbackReason = (model: CanaryOutcomeV1, tool: CanaryOutcomeV1): "model_canary_failed" | "mcp_canary_failed" | "both_canaries_failed" =>
  model === "pass" ? "mcp_canary_failed" : tool === "pass" ? "model_canary_failed" : "both_canaries_failed";

export const createLocalAgentAccess = ({
  database,
  adapters,
  grants,
  witness,
  modelOrigin,
  verifyDatabaseIdentity = () => undefined,
  now = () => new Date(),
  newId = randomUUID,
}: LocalAgentAccessOptions): AgentAccess => {
  const pending = new Map<string, PendingPlan>();
  // A refusal changes nothing durable, so it is remembered for this run only. A
  // repeat after a restart is told the plan is unknown, which is the truth.
  const refused = new Map<string, AgentResultV1>();
  const byId = new Map(adapters.map((adapter) => [adapter.agentId, adapter]));

  const expired = (plan: PendingPlan, atMs: number, wallMs: number): boolean => plan.deadlineMs <= atMs || plan.expiresAtMs <= wallMs;
  const dropExpired = (atMs: number, wallMs: number): void => { for (const [planId, plan] of pending) if (expired(plan, atMs, wallMs)) pending.delete(planId); };
  const sweep = setInterval(() => dropExpired(elapsedMs(), now().getTime()), sweepIntervalMs);
  sweep.unref();

  /**
   * One transition at a time.
   *
   * Two applies that interleave would each read a state the other then changed,
   * and both would report an attachment.
   */
  let writes: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const run = writes.then(work, work);
    writes = run.then(() => undefined, () => undefined);
    return run;
  };

  /**
   * The address and names an agent is given.
   *
   * Nothing here is a secret. The pass an agent needs is read from its own
   * environment when it runs, so a configuration file Connect writes grants
   * nothing to anyone who copies it.
   */
  const surfaceNow = (): ConnectSurfaceV1 | undefined => {
    const model = listCatalogueModels(database)[0];
    const tool = listCatalogueTools(database)[0];
    if (model === undefined || tool === undefined) return undefined;
    const origin = modelOrigin();
    if (origin.length === 0) return undefined;
    return { modelOrigin: origin, toolUrl: `${origin}/mcp`, tokenEnvName, modelKey: model.operationKey, toolKey: tool.operationKey };
  };

  /**
   * Puts an agent's file back exactly as Connect found it.
   *
   * A file that no longer holds what Connect wrote is left alone. Someone else
   * has edited it since, and writing old bytes over their work would destroy
   * it. That is reported as a conflict rather than as a restoration.
   */
  const restore = async (adapter: AgentAdapter, installation: AgentInstallationV1, row: AttachmentRow): Promise<"restored" | "changed"> => {
    const current = await adapter.readSource(installation);
    if (sourceDigest(current) === row.restoreDigest) return "restored";
    if (sourceDigest(current) !== row.managedDigest) return "changed";
    await adapter.applyManagedFragment(installation, row.restoreBytes);
    const after = await adapter.readSource(installation);
    return sourceDigest(after) === row.restoreDigest ? "restored" : "changed";
  };

  /**
   * Finishes what a stopped daemon left half done.
   *
   * A staged row means connectd died between writing an agent's file and
   * proving the agent could use it. Nothing here guesses that it worked. The
   * generation is revoked and the exact managed fragment is rolled back, so the
   * owner is never shown a half verified attachment and no second generation is
   * issued behind their back.
   */
  const recover = async (): Promise<void> => {
    for (const row of stagedAttachments(database)) {
      try {
        const adapter = byId.get(row.agentId);
        const installation = await adapter?.detect();
        if (adapter !== undefined && installation !== undefined) await restore(adapter, installation, row);
        releaseAttachment(database, row.attachmentId, { model: row.modelCanary, tool: row.toolCanary }, now().toISOString());
      } catch { /* left staged, so the next call tries again */ }
    }
  };

  const summaries = async (query: AgentQueryV1): Promise<{ readonly agents: readonly AgentSummaryV1[]; readonly degraded: boolean }> => {
    const live = new Map(liveAttachments(database).map((row) => [row.agentId, row]));
    const agents: AgentSummaryV1[] = [];
    let degraded = false;
    for (const adapter of adapters) {
      let installation: AgentInstallationV1 | undefined;
      try { installation = await adapter.detect(); } catch { degraded = true; }
      // A version Connect cannot safely edit stays visible, because the owner
      // needs to know the agent is there. It is simply never attached.
      if (installation?.supported === false && query.includeUnsupported === false) continue;
      const row = live.get(adapter.agentId);
      agents.push({
        agentId: adapter.agentId,
        displayName: adapter.displayName,
        installed: installation !== undefined,
        attached: row?.lifecycleState === "attached",
        generation: row?.generation ?? 0,
      });
    }
    return { agents, degraded };
  };

  /** The settled outcome of a plan that is already in the database. */
  const settledResult = (planId: string, planDigest: string): AgentResultV1 | undefined => {
    const row = findAttachmentByPlan(database, planId);
    if (row === undefined || row.lifecycleState === "staging") return undefined;
    // The durable record answers only for the change the owner confirmed.
    if (row.planDigest !== planDigest) return rejectedResult(planId, "invalid_confirmation");
    if (row.lifecycleState === "attached") {
      return { schema: "AgentResultV1", status: "applied", planId, planDigest: row.planDigest, currentGeneration: row.generation, verification: { modelCanary: "pass", mcpToolCanary: "pass" } };
    }
    return { schema: "AgentResultV1", status: "rolled_back", planId, planDigest: row.planDigest, reason: rollbackReason(row.modelCanary, row.toolCanary), restoredStateDigest: row.restoreDigest };
  };

  /**
   * What the owner would be agreeing to, without writing anything.
   *
   * Every reason a change cannot happen is found here, so a ready plan is a
   * plan that can actually be applied.
   */
  const planned = async (command: AgentCommandV1): Promise<PreparedPlan | { readonly reason: PlanRejectReasonV1 }> => {
    const adapter = byId.get(command.agentId);
    if (adapter === undefined) return { reason: "invalid_command" };
    let installation: AgentInstallationV1 | undefined;
    try { installation = await adapter.detect(); } catch { return { reason: "conflict" }; }
    if (installation === undefined) return { reason: "invalid_command" };
    if (!installation.supported) return { reason: "unsupported_in_c0" };

    const live = findLiveAttachment(database, command.agentId);
    if (command.kind === "attach" && live !== undefined) return { reason: "conflict" };
    if (command.kind !== "attach" && live === undefined) return { reason: "conflict" };

    const source = await adapter.readSource(installation);
    // Connect will not edit a file it could not put back byte for byte.
    if (source !== undefined && source.length > longestRestorableSource) return { reason: "unsupported_in_c0" };
    const expectedSourceDigest = sourceDigest(source);
    // A repair is the same transition against a file that has drifted. With no
    // drift there is nothing to repair, and rewriting it would be a change the
    // owner did not ask for.
    if (command.kind === "repair" && live !== undefined && expectedSourceDigest === live.managedDigest) return { reason: "conflict" };

    const shared = { command, installation, expectedGeneration: live?.generation ?? 0, expectedSourceDigest, restoreBytes: source };
    if (command.kind === "detach") {
      const removal = adapter.removeManagedFragment(installation, source);
      if (removal === undefined) return { reason: "conflict" };
      return { ...shared, bytes: removal.bytes, changes: removal.redactedChanges };
    }
    // A canary calls a real model and a real tool. Without one of each there is
    // nothing to prove the attachment with, so nothing is promised.
    const surface = surfaceNow();
    if (surface === undefined) return { reason: "conflict" };
    const fragment = adapter.compileManagedFragment(installation, source, surface);
    if (fragment === undefined) return { reason: "unsupported_in_c0" };
    return { ...shared, bytes: fragment.bytes, changes: fragment.redactedChanges };
  };

  return {
    snapshot: async (query: AgentQueryV1): Promise<AgentSnapshotV1> => {
      await serialize(recover);
      dropExpired(elapsedMs(), now().getTime());
      const { agents, degraded } = await summaries(query);
      if (agents.length === 0) return EMPTY_AGENTS;
      if (degraded) return { schema: "AgentSnapshotV1", status: "degraded", agents, degradation: "agent_unavailable" };
      return { schema: "AgentSnapshotV1", status: "ready", agents };
    },

    prepare: async (command: AgentCommandV1): Promise<AgentPlanV1> => {
      await serialize(recover);
      const at = now();
      dropExpired(elapsedMs(), at.getTime());
      const planId = newId();
      if (command.kind !== "attach" && command.kind !== "repair" && command.kind !== "detach") return rejectedPlan(planId, "invalid_command");
      const outcome = await planned(command);
      if ("reason" in outcome) return rejectedPlan(planId, outcome.reason);

      const expiresAtMs = at.getTime() + planTimeToLiveMs;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const changeSummary = { redactedChanges: outcome.changes };
      const planDigest = digest(JSON.stringify({ planId, command, expiresAt, expectedGeneration: outcome.expectedGeneration, expectedSourceDigest: outcome.expectedSourceDigest, changeSummary }));
      pending.set(planId, { ...outcome, planId, planDigest, deadlineMs: elapsedMs() + planTimeToLiveMs, issuedAtMs: at.getTime(), expiresAtMs });
      return {
        schema: "AgentPlanV1",
        planId,
        status: "ready",
        command,
        planDigest,
        expiresAt,
        expectedGeneration: outcome.expectedGeneration,
        expectedSourceDigest: outcome.expectedSourceDigest,
        changeSummary,
      };
    },

    apply: async (planId: string, confirmation: OwnerConfirmationV1): Promise<AgentResultV1> => {
      await serialize(recover);
      return serialize(async () => {
        // What the owner confirmed is read before anything is looked up, so no
        // durable record can answer for a change that was never approved.
        if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId) return rejectedResult(planId, "invalid_confirmation");
        // The database answers next, so a lost response is answered with the
        // accepted outcome across a restart rather than repeated as a second
        // ambiguous change to the same file.
        const already = settledResult(planId, confirmation.planDigest) ?? refused.get(planId);
        if (already !== undefined) return already;

        const at = now();
        const plan = pending.get(planId);
        if (plan === undefined) return rejectedResult(planId, "invalid_confirmation");
        if (expired(plan, elapsedMs(), at.getTime())) { pending.delete(planId); return rejectedResult(planId, "plan_expired"); }
        if (confirmation.planDigest !== plan.planDigest) return rejectedResult(planId, "invalid_confirmation");
        const confirmedAtMs = Date.parse(confirmation.confirmedAt);
        if (!Number.isFinite(confirmedAtMs) || confirmedAtMs < plan.issuedAtMs - confirmationSkewMs || confirmedAtMs > plan.expiresAtMs + confirmationSkewMs) return rejectedResult(planId, "invalid_confirmation");
        if (confirmation.decision === "deny") { pending.delete(planId); const denied = rejectedResult(planId, "owner_denied"); refused.set(planId, denied); return denied; }

        const adapter = byId.get(plan.command.agentId);
        if (adapter === undefined) return rejectedResult(planId, "invalid_confirmation");
        // The world is read again, after the approval. An agent that has been
        // upgraded, or a file that has changed since the owner looked, is not
        // the thing they agreed to.
        const installation = await adapter.detect();
        if (installation === undefined || installation.binaryPath !== plan.installation.binaryPath || installation.binaryVersion !== plan.installation.binaryVersion || installation.configPath !== plan.installation.configPath) {
          pending.delete(planId);
          return rejectedResult(planId, "generation_conflict");
        }
        const source = await adapter.readSource(installation);
        if (sourceDigest(source) !== plan.expectedSourceDigest) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }
        const live = findLiveAttachment(database, plan.command.agentId);
        if ((live?.generation ?? 0) !== plan.expectedGeneration) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }
        pending.delete(planId);

        if (plan.command.kind === "detach") {
          if (live === undefined) return rejectedResult(planId, "generation_conflict");
          try { await adapter.applyManagedFragment(installation, plan.bytes); }
          catch { const failed = rejectedResult(planId, "apply_failed"); refused.set(planId, failed); return failed; }
          releaseAttachment(database, live.attachmentId, { model: live.modelCanary, tool: live.toolCanary }, at.toISOString());
          const after = await adapter.readSource(installation);
          return { schema: "AgentResultV1", status: "detached", planId, planDigest: plan.planDigest, releasedGeneration: live.generation, restoredStateDigest: sourceDigest(after) };
        }

        // The durable record is written before the file is touched. From here
        // on, a daemon that dies has everything it needs to put the file back.
        verifyDatabaseIdentity();
        const row: AttachmentRow = {
          attachmentId: newId(),
          agentId: plan.command.agentId,
          generation: nextAttachmentGeneration(database, plan.command.agentId),
          lifecycleState: "staging",
          binaryPath: installation.binaryPath,
          binaryVersion: installation.binaryVersion,
          configPath: installation.configPath,
          sourceDigest: plan.expectedSourceDigest,
          managedDigest: sourceDigest(plan.bytes),
          restoreDigest: plan.expectedSourceDigest,
          restoreBytes: plan.restoreBytes,
          modelCanary: "pending",
          toolCanary: "pending",
          planId,
          planDigest: plan.planDigest,
        };
        try { insertStagedAttachment(database, row, at.toISOString()); }
        catch { return rejectedResult(planId, "generation_conflict"); }

        let model: CanaryOutcomeV1 = "pending";
        let tool: CanaryOutcomeV1 = "pending";
        try {
          await adapter.applyManagedFragment(installation, plan.bytes);
          const surface = surfaceNow();
          if (surface === undefined) throw new Error("connectd has no model and tool to prove this attachment with");
          // The pass is minted here and never written to a file. The agent
          // reads it from its own environment for the length of one canary.
          const grant = grants.issue();
          witness.watch(grant.token);
          try {
            const request = { installation, surface, grantToken: grant.token, budgetMs: canaryBudgetMs };
            const modelReport = await adapter.runCanary(request, "model");
            // The adapter's report is not the evidence. What this daemon saw
            // arrive on this exact pass is, because a command can print a
            // convincing transcript without one call reaching connectd.
            model = modelReport.ran && witness.sawCall(grant.token, "model") ? "pass" : "fail";
            const toolReport = await adapter.runCanary(request, "tool");
            tool = toolReport.ran && witness.sawCall(grant.token, "tool") ? "pass" : "fail";
          } finally {
            witness.forget(grant.token);
          }
        } catch {
          model = model === "pass" ? "pass" : "fail";
          tool = "fail";
        }

        if (model === "pass" && tool === "pass") {
          settleStagedAttachment(database, row.attachmentId, at.toISOString());
          return { schema: "AgentResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: row.generation, verification: { modelCanary: "pass", mcpToolCanary: "pass" } };
        }

        // Nothing was proved, so nothing stays. The file goes back to the exact
        // bytes that were there, and the generation is spent: it is never
        // handed out again, so a stale file can always be told from a live one.
        let restored: "restored" | "changed" = "changed";
        try { restored = await restore(adapter, installation, row); } catch { restored = "changed"; }
        releaseAttachment(database, row.attachmentId, { model, tool }, at.toISOString());
        if (restored === "changed") { const failed = rejectedResult(planId, "generation_conflict"); refused.set(planId, failed); return failed; }
        return { schema: "AgentResultV1", status: "rolled_back", planId, planDigest: plan.planDigest, reason: rollbackReason(model, tool), restoredStateDigest: row.restoreDigest };
      });
    },
  };
};
