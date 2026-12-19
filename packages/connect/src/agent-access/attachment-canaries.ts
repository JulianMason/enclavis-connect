import { randomUUID } from "node:crypto";
import type { AgentVerificationV1, CanaryStopV1 } from "../contracts/types.js";
import { givesConnectModel, type AgentAdapter, type AgentInstallationV1, type CanaryKindV1, type CanaryRequestV1, type ConnectSurfaceV1 } from "../internal/agents/agent-adapter.js";
import type { CanaryWitness } from "../internal/agents/canary-witness.js";
import type { GrantRegister } from "../internal/agents/grants.js";
import type { AttachmentRow, CanaryOutcomeV1 } from "../internal/persistence/attachment-store.js";
import { sourceDigest, type PreparedPlan } from "./agent-access-primitives.js";
import type { createAgentSurfaceResolver } from "./agent-surface-resolver.js";
import { repairSay, type RepairSteps } from "./repair-progress.js";
import { proveToolCanary } from "./tool-canary-retry.js";

/** What the checks found so far. A check that throws leaves what it had already found here. */
export interface CanaryTally {
  model: CanaryOutcomeV1;
  tool: CanaryOutcomeV1;
  readonly detail: { model?: string; tool?: string };
  readonly stop: { model?: CanaryStopV1; tool?: CanaryStopV1 };
}

type Proof = { readonly outcome: CanaryOutcomeV1; readonly detail?: string; readonly stop?: CanaryStopV1 };

interface AttachmentCanaryOptions {
  readonly proves: (adapter: AgentAdapter, request: CanaryRequestV1, kind: CanaryKindV1, operationKey: string) => Promise<Proof>;
  readonly grants: GrantRegister;
  readonly witness: CanaryWitness;
  readonly surfaceNow: ReturnType<typeof createAgentSurfaceResolver>;
  readonly capabilities: (adapter: AgentAdapter) => { readonly model: boolean };
  readonly canaryBudgetMs: number;
  /** The pass each agent's check runs on now, so an agent that asks Connect for its pass during the check gets that one. */
  readonly checking?: Map<string, string>;
}

/**
 * Runs the model check, then the tool check, on the file just written, under
 * the attachment's pass or, for an agent with none, a pass for each check.
 */
export const createAttachmentCanaries = ({ proves, grants, witness, surfaceNow, capabilities, canaryBudgetMs, checking }: AttachmentCanaryOptions) =>
  async (adapter: AgentAdapter, agentId: string, installation: AgentInstallationV1, surface: ConnectSurfaceV1, attachmentSecret: string | undefined, tally: CanaryTally, allowed = false, steps?: RepairSteps, written?: { readonly digest: string; readonly generation: number }): Promise<void> => {
    const name = adapter.displayName;
    // Connect gives a harness its pass only while the file still sends it to Connect. An edit that moved Connect's
    // lines while a test ran ends that pass, so the step names that edit rather than a model or tool that failed.
    const failStep = async (step: "model" | "tool", say: string): Promise<void> => {
      const now = written === undefined ? undefined : await adapter.readSource(installation).catch(() => undefined);
      if (written !== undefined && sourceDigest(now) !== written.digest && !adapter.holdsConnect(now, surface.modelOrigin, written.generation)) steps?.fail(step, repairSay.changedInTest(name), "settings_changed");
      else steps?.fail(step, say);
    };
    // One pass for each check, never one pass for both.
    //
    // A pass is minted here and never written to a file: the agent reads
    // it from its own environment for the length of one check. Each check
    // may take its whole budget, and two whole budgets outlast a pass, so
    // one pass covering both would end while the second check was still
    // working and an agent that answered would be recorded as silent.
    //
    // The pass ends with its own check rather than five minutes later, so
    // nothing that ran for this proof keeps any authority.
    const prove = async (kind: CanaryKindV1, operationKey: string, proofSurface = surface): Promise<Proof> => {
      const legacy = attachmentSecret === undefined ? grants.issue(agentId) : undefined;
      const authority = attachmentSecret ?? legacy?.token;
      if (authority === undefined) return { outcome: "fail" };
      if (legacy !== undefined) checking?.set(agentId, legacy.token);
      steps?.start("start");
      let spawned = false;
      const started = (): void => { spawned = true; steps?.done("start", repairSay.started); steps?.start(kind); };
      try {
        const proof = await proves(adapter, { installation, surface: proofSurface, grantToken: authority, toolCanaryRequestId: kind === "tool" ? `canary-${randomUUID()}` : undefined, budgetMs: canaryBudgetMs, started }, kind, operationKey);
        if (!spawned) steps?.fail("start", repairSay.notStarted(name, proof.stop));
        return proof;
      }
      finally {
        witness.forget(authority);
        if (legacy !== undefined) { grants.revoke(legacy.token); if (checking?.get(agentId) === legacy.token) checking.delete(agentId); }
      }
    };
    // An Enclavis model answers this harness only after the owner presses Allow, which is never part of attaching.
    // The tool check needs that model too, so both wait and neither is called tested.
    if (!allowed && surface.hostedModel === true) { tally.model = "skipped"; if (surface.toolKey !== undefined) tally.tool = "skipped"; for (const step of ["start", "model", "tool"] as const) steps?.skip(step); return; }
    if (givesConnectModel(capabilities(adapter).model, surface)) {
      const proof = await prove("model", surface.modelKey);
      tally.model = proof.outcome;
      if (proof.outcome === "pass") steps?.done("model", repairSay.model(name, true)); else await failStep("model", repairSay.model(name, false));
      if (proof.detail !== undefined) tally.detail.model = proof.detail;
      if (proof.stop !== undefined) tally.stop.model = proof.stop;
    }
    else steps?.skip("model");
    if (surface.toolKey !== undefined && (tally.model === "pass" || tally.model === "skipped")) {
      // A catalogue revision is intentionally a snapshot boundary. A
      // model canary is long enough for a background source refresh to
      // advance that boundary, so do not hand the subsequent tool
      // canary the address captured before the model ran. The generic
      // MCP server and the configured model must still be exactly the
      // planned ones; only its safe, read-only probe is re-read. It is read
      // once: every attempt calls that one tool, and only its own retry
      // safety allows a second attempt.
      const current = await surfaceNow(true, givesConnectModel(capabilities(adapter).model, surface));
      if (typeof current !== "object" || current.toolKey === undefined
        || current.modelOrigin !== surface.modelOrigin || current.modelKey !== surface.modelKey) {
        tally.detail.tool = "the current tool surface was unavailable before the harness check";
        tally.tool = "fail";
        steps?.start("tool");
        steps?.fail("tool", "Connect tools were not ready for the test.");
        return;
      }
      const toolSurface = { ...surface, toolKey: current.toolKey, toolInvocation: current.toolInvocation, toolCanaryRetrySafe: current.toolCanaryRetrySafe };
      const proveCurrentTool = async (): Promise<CanaryOutcomeV1> => {
        const proof = await prove("tool", toolSurface.toolKey, toolSurface);
        if (proof.detail === undefined) delete tally.detail.tool; else tally.detail.tool = proof.detail;
        if (proof.stop === undefined) delete tally.stop.tool; else tally.stop.tool = proof.stop;
        return proof.outcome;
      };
      tally.tool = await proveToolCanary(proveCurrentTool, current.toolCanaryRetrySafe === true);
      if (tally.tool === "pass") steps?.done("tool", repairSay.tool(name, true)); else await failStep("tool", repairSay.tool(name, false));
    }
    else if (surface.toolKey !== undefined) tally.tool = "skipped";
    else steps?.skip("tool");
    steps?.skip("start");
  };

/**
 * The owner's file a later detach owes back once the checks pass.
 *
 * A repair's source is the owner's current drifted file, so that file, with any
 * of Connect's lines taken out when planned, is the exact pre-image a later
 * detach owes. Carrying an older attachment's pre-image here
 * would make a successful repair silently erase their edits on detach. A
 * model-only tools upgrade is different: it starts from the exact previous
 * managed file and retains that earlier owner pre-image.
 */
export const restoreOwed = (plan: PreparedPlan, live: Pick<AttachmentRow, "restoreDigest" | "restoreBytes"> | undefined): Pick<AttachmentRow, "restoreDigest" | "restoreBytes"> =>
  plan.restoreAfterApply !== undefined
    ? { restoreDigest: sourceDigest(plan.restoreAfterApply.bytes), restoreBytes: plan.restoreAfterApply.bytes }
    : plan.command.kind === "repair"
    ? { restoreDigest: plan.expectedSourceDigest, restoreBytes: plan.restoreBytes }
    : { restoreDigest: live?.restoreDigest ?? plan.expectedSourceDigest, restoreBytes: live?.restoreBytes ?? plan.restoreBytes };

/**
 * The file read once more before anything is called attached. An agent that
 * rewrote it while proving itself would leave the owner told they are
 * attached through a file that no longer says so.
 */
export const fileAfterCanaries = async (adapter: AgentAdapter, installation: AgentInstallationV1, applied: string | undefined, managedDigest: string, restoreBytes: string | undefined, generation: number, origin: string) => {
  const after = await adapter.readSource(installation).catch(() => undefined);
  const rewrite = sourceDigest(after) === managedDigest ? undefined : adapter.acceptCanaryRewrite?.(applied, after, restoreBytes);
  const holds = sourceDigest(after) === managedDigest || (rewrite !== undefined && adapter.holdsConnect(after, origin, generation))
    || adapter.holdsConnectAfterCanary?.(after, origin) === true;
  return { after, rewrite, holds };
};

export const appliedVerification = (model: "pass" | "skipped", tool: "pass" | "skipped"): AgentVerificationV1 =>
  ({ modelCanary: model === "skipped" ? "not_configured" : "pass", mcpToolCanary: tool === "skipped" ? "not_configured" : "pass", attachmentMode: model === "skipped" ? "mcp_only" : tool === "skipped" ? "model_only" : "model_and_tools" });
