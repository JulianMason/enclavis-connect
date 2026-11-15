import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { Packages } from "../../packages/index.js";
import type { AgentAddedSkillV1, AgentPlanSkillV1, AgentPlanV1, AgentResultV1 } from "../../contracts/types.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import { listPackageInstallations, listPackageProjectionIntents } from "../persistence/package-store.js";

/**
 * Attaching a harness also gives it the enabled Packages with a Skill. The
 * attach plan names them; the owner's approval of that plan is the approval of
 * each set_targets change, which runs once the harness is attached because a
 * Package can only be written to an attached harness. So the digest the owner
 * confirms covers the Packages too: the plan shows one taken over the attach
 * plan and its skillsToAdd, and only a confirmation of that digest, with the
 * same Packages still to add, reaches the attach plan under its own digest.
 */
const digestOf = (planDigest: string, skillsToAdd: readonly AgentPlanSkillV1[]): string => createHash("sha256").update(JSON.stringify({ planDigest, skillsToAdd })).digest("hex");

export const createAttachSkills = (agents: AgentAccess, packages: Packages, database: DatabaseSync) => {
  // What each plan showed, so an approval adds exactly the Packages it named. An entry goes with its
  // plan: when AgentAccess closes it (applied, denied, expired or withdrawn by a newer sheet) or it
  // expires. An approved one is held while its apply runs, for at most applyingMs.
  // ponytail: the newest shownLimit entries, swept every sweepMs as well as on each prepare.
  const shownLimit = 256;
  const sweepMs = 60_000;
  const applyingMs = 30 * 60_000;
  const shown = new Map<string, { readonly agentId: string; readonly skills: readonly AgentPlanSkillV1[]; readonly untilMs: number; readonly attachDigest: string; readonly planDigest: string; readonly applying: boolean }>();
  const sweep = (): void => {
    for (const [planId, held] of shown) if (held.untilMs <= Date.now() || !held.applying && agents.planOpen?.(planId) === false) shown.delete(planId);
  };
  setInterval(sweep, sweepMs).unref();
  // ponytail: the last 256 digests a plan with Packages was confirmed under, in memory, so a lost answer asked again is answered.
  const confirmedAs = new Map<string, { readonly attachDigest: string; readonly planDigest: string }>();
  // The harnesses Connect keeps a copy for, attached or not: a detached harness can still have its copy.
  const holdersOf = (packageId: string, revision: number): readonly string[] => {
    const installation = listPackageInstallations(database).find((row) => row.packageId === packageId && row.revision === revision && row.lifecycleState !== "uninstalled");
    return installation === undefined ? [] : [...new Set(listPackageProjectionIntents(database, installation.installationId).filter((intent) => intent.desiredState === "present").map((intent) => intent.targetId))];
  };

  /** The enabled Packages with a Skill this harness would be given, in the order the Package list holds them. */
  const skillsFor = async (agentId: string): Promise<readonly AgentPlanSkillV1[]> => {
    const snapshot = await agents.snapshot({});
    if (snapshot.agents.find((agent) => agent.agentId === agentId)?.readsSkills !== true) return [];
    // A harness that reads another harness's folder already sees that copy.
    const seen = (packageId: string): boolean => snapshot.agents.some((agent) => (agent.skillProjections ?? []).some((copy) => copy.packageId === packageId && (copy.alsoSeenBy ?? []).some((reader) => reader.agentId === agentId)));
    const skills: AgentPlanSkillV1[] = [];
    for (const item of (await packages.snapshot()).packages) {
      if (item.lifecycleState !== "enabled" || !(item.contributions ?? []).some((contribution) => contribution.kind === "skill")) continue;
      if (!holdersOf(item.packageId, item.revision).includes(agentId) && !seen(item.packageId)) skills.push({ packageId: item.packageId, revision: item.revision, label: item.label });
    }
    return skills;
  };

  const plan = async (prepared: AgentPlanV1): Promise<AgentPlanV1> => {
    sweep();
    if (prepared.status !== "ready" || (prepared.command.kind !== "attach" && prepared.command.kind !== "attach_model")) return prepared;
    const agentId = prepared.command.agentId;
    const skills = await skillsFor(agentId);
    if (skills.length === 0) return prepared;
    const planDigest = digestOf(prepared.planDigest, skills);
    shown.set(prepared.planId, { agentId, skills, untilMs: Date.parse(prepared.expiresAt), attachDigest: prepared.planDigest, planDigest, applying: false });
    if (shown.size > shownLimit) shown.delete(shown.keys().next().value!);
    return { ...prepared, planDigest, skillsToAdd: skills };
  };

  /**
   * The attach plan's own digest for a confirmation of the digest the owner was
   * shown, or the answer when it does not hold. A plan without Packages passes
   * through as it is.
   */
  const confirm = async (planId: string, planDigest: string, decision: "approve" | "deny"): Promise<string | AgentResultV1> => {
    const held = shown.get(planId);
    const settled = held ?? confirmedAs.get(planId);
    if (settled === undefined) return planDigest;
    if (planDigest !== settled.planDigest) return { schema: "AgentResultV1", status: "rejected", planId, reason: "invalid_confirmation" };
    if (held !== undefined && decision === "approve" && JSON.stringify(await skillsFor(held.agentId)) !== JSON.stringify(held.skills)) {
      return { schema: "AgentResultV1", status: "rejected", planId, reason: "generation_conflict", detail: "The Packages this harness would be given changed after this plan was made. Plan the attach again to see them." };
    }
    if (held !== undefined && decision === "approve") shown.set(planId, { ...held, applying: true, untilMs: Date.now() + applyingMs });
    confirmedAs.delete(planId);
    confirmedAs.set(planId, { attachDigest: settled.attachDigest, planDigest: settled.planDigest });
    if (confirmedAs.size > 256) confirmedAs.delete(confirmedAs.keys().next().value!);
    return settled.attachDigest;
  };

  const applied = async (planId: string, settled: AgentResultV1, confirmationContext: string): Promise<AgentResultV1> => {
    // The answer names the digest the owner confirmed, not the attach plan's own.
    const shownAs = confirmedAs.get(planId)?.planDigest;
    const result = shownAs !== undefined && "planDigest" in settled ? { ...settled, planDigest: shownAs } : settled;
    const held = shown.get(planId);
    if (held === undefined) return result;
    if (result.status === "rejected" && result.reason === "generation_conflict") { shown.set(planId, { ...held, applying: false }); return result; }
    shown.delete(planId);
    if (result.status !== "applied") return result;
    const skillsAdded: AgentAddedSkillV1[] = [];
    for (const skill of held.skills) {
      const notAdded = (detail: string): void => { skillsAdded.push({ ...skill, status: "not_added", detail }); };
      const attached = new Set((await agents.snapshot({})).agents.filter((agent) => agent.attached).map((agent) => agent.agentId));
      const agentIds = [...new Set([...holdersOf(skill.packageId, skill.revision).filter((agentId) => attached.has(agentId)), held.agentId])];
      const packagePlan = await packages.prepare({ kind: "set_targets", packageId: skill.packageId, revision: skill.revision, agentIds }, undefined);
      if (packagePlan.status !== "ready") { notAdded(packagePlan.detail ?? "Connect could not plan this Package for the harness. Add it from the Package, then try again."); continue; }
      // The owner approved an addition. A change that would also take a copy out waits for the owner to choose it on the Package.
      const removed = packagePlan.removedTargets ?? [];
      if (removed.length > 0) { notAdded(`Adding it now would also take the copy out of ${removed.map((target) => target.folder).join(" and ")}. Choose the harnesses on the Package instead.`); continue; }
      const outcome = await packages.apply(packagePlan.planId, createOwnerConfirmation({ planId: packagePlan.planId, planDigest: packagePlan.planDigest, decision: "approve", confirmationContext, confirmedAt: new Date().toISOString() }));
      if (outcome.status === "applied") skillsAdded.push({ ...skill, status: "added", written: outcome.written ?? [] });
      else notAdded(outcome.detail ?? "Connect could not write this Package for the harness. Add it from the Package, then try again.");
    }
    return { ...result, skillsAdded };
  };

  return { plan, confirm, applied };
};
