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
 * Package can only be written to an attached harness.
 */
export const createAttachSkills = (agents: AgentAccess, packages: Packages, database: DatabaseSync) => {
  // What each plan showed, kept until the plan would expire, so an approval adds exactly the Packages it named.
  const shown = new Map<string, { readonly agentId: string; readonly skills: readonly AgentPlanSkillV1[]; readonly untilMs: number }>();
  // The harnesses Connect keeps a copy for, attached or not: a detached harness can still have its copy.
  const holdersOf = (packageId: string, revision: number): readonly string[] => {
    const installation = listPackageInstallations(database).find((row) => row.packageId === packageId && row.revision === revision && row.lifecycleState !== "uninstalled");
    return installation === undefined ? [] : [...new Set(listPackageProjectionIntents(database, installation.installationId).filter((intent) => intent.desiredState === "present").map((intent) => intent.targetId))];
  };

  const plan = async (prepared: AgentPlanV1): Promise<AgentPlanV1> => {
    for (const [planId, held] of shown) if (held.untilMs <= Date.now()) shown.delete(planId);
    if (prepared.status !== "ready" || (prepared.command.kind !== "attach" && prepared.command.kind !== "attach_model")) return prepared;
    const agentId = prepared.command.agentId;
    const snapshot = await agents.snapshot({});
    if (snapshot.agents.find((agent) => agent.agentId === agentId)?.readsSkills !== true) return prepared;
    // A harness that reads another harness's folder already sees that copy.
    const seen = (packageId: string): boolean => snapshot.agents.some((agent) => (agent.skillProjections ?? []).some((copy) => copy.packageId === packageId && (copy.alsoSeenBy ?? []).some((reader) => reader.agentId === agentId)));
    const skills: AgentPlanSkillV1[] = [];
    for (const item of (await packages.snapshot()).packages) {
      if (item.lifecycleState !== "enabled" || !(item.contributions ?? []).some((contribution) => contribution.kind === "skill")) continue;
      if (!holdersOf(item.packageId, item.revision).includes(agentId) && !seen(item.packageId)) skills.push({ packageId: item.packageId, revision: item.revision, label: item.label });
    }
    if (skills.length === 0) return prepared;
    shown.set(prepared.planId, { agentId, skills, untilMs: Date.parse(prepared.expiresAt) });
    return { ...prepared, skillsToAdd: skills };
  };

  const applied = async (planId: string, result: AgentResultV1, confirmationContext: string): Promise<AgentResultV1> => {
    const held = shown.get(planId);
    if (held === undefined || result.status === "rejected" && result.reason === "generation_conflict") return result;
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

  return { plan, applied };
};
