import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { Packages } from "../../packages/index.js";
import type { AgentAddedSkillV1, AgentPlanSkillV1, AgentPlanV1, AgentRemovedSkillV1, AgentResultV1, PackageSkillReaderV1 } from "../../contracts/types.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import { createPlanTombstones } from "../plan-tombstones.js";
import { listPackageInstallations, listPackageProjectionInPlace } from "../persistence/package-store.js";
import { clearAttachFollowUp, listAttachFollowUps, recordAttachFollowUp } from "../persistence/attach-followup-store.js";
import { findAttachmentByPlan, findLiveAttachment, findSuccessorAttachment, type AttachmentRow } from "../persistence/attachment-store.js";

/**
 * Attaching a harness also gives it the enabled Packages with a Skill. The
 * attach plan names them; the owner's approval of that plan is the approval of
 * each set_targets change, which runs once the harness is attached because a
 * Package can only be written to an attached harness. So the digest the owner
 * confirms covers the Packages too: the plan shows one taken over the attach
 * plan and its skillsToAdd, and only a confirmation of that digest, with the
 * same Packages still to add, reaches the attach plan under its own digest.
 * Detaching takes back what attaching gave: the detach plan names the copies
 * Connect keeps in that harness, and they come out once the detach applies. A
 * harness that sees a copy only through the detached harness's folder is named
 * on it, and gets its own copy in the same change, so it keeps the Skill.
 */
type Direction = "add" | "remove";
const digestOf = (planDigest: string, skills: readonly AgentPlanSkillV1[], direction: Direction): string =>
  createHash("sha256").update(JSON.stringify(direction === "add" ? { planDigest, skillsToAdd: skills } : { planDigest, skillsToRemove: skills })).digest("hex");

// The harnesses with a copy Connect keeps on disk now, attached or not: a detached harness can still have its copy.
const holdersOf = (database: DatabaseSync, packageId: string, revision: number): readonly string[] => {
  const installation = listPackageInstallations(database).find((row) => row.packageId === packageId && row.revision === revision && row.lifecycleState !== "uninstalled");
  return installation === undefined ? [] : [...new Set(listPackageProjectionInPlace(database, installation.installationId).map((receipt) => receipt.attachmentId))];
};

/** Adds each Skill an approved attach named to its now attached harness, or says why it did not. */
const addSkills = async (agents: AgentAccess, packages: Packages, database: DatabaseSync, agentId: string, skills: readonly AgentPlanSkillV1[], confirmationContext: string): Promise<readonly AgentAddedSkillV1[]> => {
  const skillsAdded: AgentAddedSkillV1[] = [];
  for (const skill of skills) {
    const notAdded = (detail: string): void => { skillsAdded.push({ ...skill, status: "not_added", detail }); };
    const attached = new Set((await agents.snapshot({})).agents.filter((agent) => agent.attached).map((agent) => agent.agentId));
    const agentIds = [...new Set([...holdersOf(database, skill.packageId, skill.revision).filter((holder) => attached.has(holder)), agentId])];
    const packagePlan = await packages.prepare({ kind: "set_targets", packageId: skill.packageId, revision: skill.revision, agentIds }, undefined);
    if (packagePlan.status !== "ready") { notAdded(packagePlan.detail ?? "Connect could not plan this Package for the harness. Add it from the Package, then try again."); continue; }
    // The owner approved an addition. A change that would also take a copy out waits for the owner to choose it on the Package.
    const removed = packagePlan.removedTargets ?? [];
    if (removed.length > 0) { notAdded(`Adding it now would also take the copy out of ${removed.map((target) => target.folder).join(" and ")}. Choose the harnesses on the Package instead.`); continue; }
    const outcome = await packages.apply(packagePlan.planId, createOwnerConfirmation({ planId: packagePlan.planId, planDigest: packagePlan.planDigest, decision: "approve", confirmationContext, confirmedAt: new Date().toISOString() }));
    if (outcome.status === "applied") skillsAdded.push({ ...skill, status: "added", written: outcome.written ?? [] });
    else notAdded(outcome.detail ?? "Connect could not write this Package for the harness. Add it from the Package, then try again.");
  }
  return skillsAdded;
};

/** Takes each Skill copy an approved detach named out of its now detached harness, or says why it stayed. */
const removeSkills = async (agents: AgentAccess, packages: Packages, database: DatabaseSync, agentId: string, skills: readonly AgentPlanSkillV1[], confirmationContext: string): Promise<readonly AgentRemovedSkillV1[]> => {
  const skillsRemoved: AgentRemovedSkillV1[] = [];
  for (const { keptBy: named, ...planned } of skills) {
    // A reader detached since the plan is no longer Connect's to write to, so the answer names only the readers that got a copy.
    const attached = new Set((await agents.snapshot({})).agents.filter((agent) => agent.attached).map((agent) => agent.agentId));
    const keptBy = (named ?? []).filter((reader) => attached.has(reader.agentId));
    const skill = keptBy.length === 0 ? planned : { ...planned, keptBy };
    const notRemoved = (detail: string): void => { skillsRemoved.push({ ...skill, status: "not_removed", detail }); };
    const agentIds = [...new Set([...holdersOf(database, skill.packageId, skill.revision).filter((holder) => holder !== agentId), ...keptBy.map((reader) => reader.agentId)])];
    const packagePlan = await packages.prepare({ kind: "set_targets", packageId: skill.packageId, revision: skill.revision, agentIds }, undefined);
    if (packagePlan.status !== "ready") { notRemoved(packagePlan.detail ?? "Connect could not plan taking this Package out of the harness. Choose its harnesses on the Package."); continue; }
    // The owner approved taking this harness's copy out, and nothing else.
    const others = (packagePlan.removedTargets ?? []).filter((target) => target.attachmentId !== agentId);
    if (others.length > 0) { notRemoved(`Taking it out now would also take the copy out of ${others.map((target) => target.folder).join(" and ")}. Choose the harnesses on the Package instead.`); continue; }
    const outcome = await packages.apply(packagePlan.planId, createOwnerConfirmation({ planId: packagePlan.planId, planDigest: packagePlan.planDigest, decision: "approve", confirmationContext, confirmedAt: new Date().toISOString() }));
    if (outcome.status === "applied") skillsRemoved.push({ ...skill, status: "removed", removed: outcome.removed ?? [] });
    else notRemoved(outcome.detail ?? "Connect could not take this Package out of the harness. Choose its harnesses on the Package.");
  }
  return skillsRemoved;
};

/** Where an approved attach ended. A repair puts a new row in place of a stopped one, so each released row is followed to the one that replaced it. */
const landingOf = (database: DatabaseSync, planId: string): AttachmentRow | undefined => {
  let row = findAttachmentByPlan(database, planId);
  while (row?.lifecycleState === "detached") {
    const next = findSuccessorAttachment(database, row.attachmentId);
    if (next === undefined) break;
    row = next;
  }
  return row;
};

/**
 * Settles each approved attach that still owes its harness Skills. One that landed attached is
 * given each Skill it does not hold yet. One still staged, as a stop can leave it until the owner
 * repairs it, keeps its record. One rolled back or detached owes nothing. At start every record is
 * settled; after an apply only this harness's, and a record with no row yet is left to its own apply.
 */
const settleOwedSkills = async (agents: AgentAccess, packages: Packages, database: DatabaseSync, only?: { readonly agentId: string; readonly finishedPlanId: string }): Promise<readonly AgentAddedSkillV1[]> => {
  const settled: AgentAddedSkillV1[] = [];
  for (const owed of listAttachFollowUps(database)) {
    if (owed.direction !== "add" || only !== undefined && owed.agentId !== only.agentId) continue;
    const landed = landingOf(database, owed.planId);
    if (landed?.lifecycleState === "staging" || landed === undefined && only !== undefined && owed.planId !== only.finishedPlanId) continue;
    const holds = (skill: AgentPlanSkillV1): boolean => holdersOf(database, skill.packageId, skill.revision).includes(owed.agentId);
    const added = landed?.lifecycleState === "attached" && landed.agentId === owed.agentId ? await addSkills(agents, packages, database, owed.agentId, owed.skills.filter((skill) => !holds(skill)), owed.confirmationContext) : [];
    for (const skill of added) console.error(JSON.stringify({ event: "attach_skill_recovered", agentId: owed.agentId, packageId: skill.packageId, status: skill.status }));
    settled.push(...added);
    clearAttachFollowUp(database, owed.planId);
  }
  return settled;
};

/**
 * Finishes what a stopped daemon owed an approved attach or detach. An attach settles as above. A
 * detached harness has each copy it still holds taken out; a detach that left the harness attached
 * owes nothing. A record goes only once this is done.
 */
export const recoverAttachSkills = async (agents: AgentAccess, packages: Packages, database: DatabaseSync): Promise<void> => {
  await settleOwedSkills(agents, packages, database);
  for (const owed of listAttachFollowUps(database)) {
    if (owed.direction !== "remove") continue;
    const holds = (skill: AgentPlanSkillV1): boolean => holdersOf(database, skill.packageId, skill.revision).includes(owed.agentId);
    const settled = findLiveAttachment(database, owed.agentId) === undefined ? await removeSkills(agents, packages, database, owed.agentId, owed.skills.filter(holds), owed.confirmationContext) : [];
    for (const skill of settled) console.error(JSON.stringify({ event: "attach_skill_recovered", agentId: owed.agentId, packageId: skill.packageId, status: skill.status }));
    clearAttachFollowUp(database, owed.planId);
  }
};

/** The harnesses that see a Package's copy only because they read the folder Connect keeps it in for this holder. */
const readersOf = (snapshot: Awaited<ReturnType<AgentAccess["snapshot"]>>, packageId: string, holder: string): readonly PackageSkillReaderV1[] =>
  [...new Map((snapshot.agents.find((agent) => agent.agentId === holder)?.skillProjections ?? []).filter((copy) => copy.packageId === packageId && copy.targetId === holder).flatMap((copy) => copy.alsoSeenBy ?? []).map((reader) => [reader.agentId, reader] as const)).values()];

export const createAttachSkills = (agents: AgentAccess, packages: Packages, database: DatabaseSync) => {
  // What each plan showed, so an approval adds exactly the Packages it named. An entry goes with its
  // plan: when AgentAccess closes it (applied, denied, expired or withdrawn by a newer sheet) or it
  // expires. An approved one is held while its apply runs, for at most applyingMs.
  // ponytail: the newest shownLimit entries, swept every sweepMs as well as on each prepare.
  const shownLimit = 256;
  const sweepMs = 60_000;
  const applyingMs = 30 * 60_000;
  const shown = new Map<string, { readonly agentId: string; readonly direction: Direction; readonly skills: readonly AgentPlanSkillV1[]; readonly untilMs: number; readonly attachDigest: string; readonly planDigest: string; readonly applying: boolean }>();
  // An entry that goes before its plan was confirmed closes that plan, and its id stays a while, so a late approval is told it expired.
  const dropped = createPlanTombstones<true>();
  const drop = (planId: string, held: { readonly applying: boolean }): void => {
    shown.delete(planId);
    dropped.set(planId, true);
    if (!held.applying) agents.closePlan?.(planId);
  };
  const sweep = (): void => {
    for (const [planId, held] of shown) if (held.untilMs <= Date.now() || !held.applying && agents.planOpen?.(planId) === false) drop(planId, held);
  };
  setInterval(sweep, sweepMs).unref();
  // ponytail: the last 256 digests a plan with Packages was confirmed under, in memory, so a lost answer asked again is answered.
  const confirmedAs = new Map<string, { readonly attachDigest: string; readonly planDigest: string }>();

  /** The enabled Packages with a Skill this harness would be given, in the order the Package list holds them. */
  const skillsFor = async (agentId: string): Promise<readonly AgentPlanSkillV1[]> => {
    const snapshot = await agents.snapshot({});
    if (snapshot.agents.find((agent) => agent.agentId === agentId)?.readsSkills !== true) return [];
    const skills: AgentPlanSkillV1[] = [];
    for (const item of (await packages.snapshot()).packages) {
      if (item.lifecycleState !== "enabled" || !(item.contributions ?? []).some((contribution) => contribution.kind === "skill")) continue;
      const holders = holdersOf(database, item.packageId, item.revision);
      // A harness that reads another harness's folder already sees a copy that is there.
      if (!holders.includes(agentId) && !holders.some((holder) => readersOf(snapshot, item.packageId, holder).some((reader) => reader.agentId === agentId))) skills.push({ packageId: item.packageId, revision: item.revision, label: item.label });
    }
    return skills;
  };
  /**
   * The enabled Packages with a Skill whose copy Connect keeps for this harness, which a detach takes out,
   * each with the attached harnesses that see it only through this harness's folder.
   */
  const skillsHeldBy = async (agentId: string): Promise<readonly AgentPlanSkillV1[]> => {
    const snapshot = await agents.snapshot({});
    const attachedReaders = new Set(snapshot.agents.filter((agent) => agent.attached && agent.readsSkills === true).map((agent) => agent.agentId));
    return (await packages.snapshot()).packages.flatMap((item) => {
      const holders = holdersOf(database, item.packageId, item.revision);
      if (item.lifecycleState !== "enabled" || !(item.contributions ?? []).some((contribution) => contribution.kind === "skill") || !holders.includes(agentId)) return [];
      const seenElsewhere = new Set(holders.filter((holder) => holder !== agentId).flatMap((holder) => [holder, ...readersOf(snapshot, item.packageId, holder).map((reader) => reader.agentId)]));
      const keptBy = readersOf(snapshot, item.packageId, agentId).filter((reader) => attachedReaders.has(reader.agentId) && !seenElsewhere.has(reader.agentId));
      return [{ packageId: item.packageId, revision: item.revision, label: item.label, ...keptBy.length === 0 ? {} : { keptBy } }];
    });
  };
  const skillsOf = (direction: Direction, agentId: string): Promise<readonly AgentPlanSkillV1[]> => direction === "add" ? skillsFor(agentId) : skillsHeldBy(agentId);

  const plan = async (prepared: AgentPlanV1): Promise<AgentPlanV1> => {
    sweep();
    if (prepared.status !== "ready" || (prepared.command.kind !== "attach" && prepared.command.kind !== "attach_model" && prepared.command.kind !== "detach")) return prepared;
    const agentId = prepared.command.agentId;
    const direction: Direction = prepared.command.kind === "detach" ? "remove" : "add";
    const skills = await skillsOf(direction, agentId);
    if (skills.length === 0) return prepared;
    const planDigest = digestOf(prepared.planDigest, skills, direction);
    const holderName = (await agents.snapshot({})).agents.find((agent) => agent.agentId === agentId)?.displayName ?? agentId;
    const kept = skills.flatMap((skill) => (skill.keptBy ?? []).map((reader) => `${reader.displayName} reads ${skill.label} from ${holderName}'s folder, so Connect writes ${reader.displayName} its own copy first. ${reader.displayName} keeps ${skill.label} in its own folder.`));
    // A newer plan from the same window can replace this one while the Skills are read; the late older one then expires and keeps nothing.
    if (agents.planOpen?.(prepared.planId) === false) return { schema: "AgentPlanV1", planId: prepared.planId, status: "expired", reason: "expired", expiredAt: new Date().toISOString() };
    shown.set(prepared.planId, { agentId, direction, skills, untilMs: Date.parse(prepared.expiresAt), attachDigest: prepared.planDigest, planDigest, applying: false });
    if (shown.size > shownLimit) { const [oldest, held] = shown.entries().next().value!; drop(oldest, held); }
    const changeSummary = kept.length === 0 ? prepared.changeSummary : { ...prepared.changeSummary, redactedChanges: [...prepared.changeSummary.redactedChanges, ...kept] };
    return { ...prepared, planDigest, changeSummary, ...direction === "add" ? { skillsToAdd: skills } : { skillsToRemove: skills } };
  };

  /**
   * The attach plan's own digest for a confirmation of the digest the owner was
   * shown, or the answer when it does not hold. A plan without Packages passes
   * through as it is.
   */
  const confirm = async (planId: string, planDigest: string, decision: "approve" | "deny", confirmationContext: string): Promise<string | AgentResultV1> => {
    const held = shown.get(planId);
    const settled = held ?? confirmedAs.get(planId);
    if (settled === undefined) return dropped.has(planId) ? { schema: "AgentResultV1", status: "rejected", planId, reason: "plan_expired" } : planDigest;
    if (planDigest !== settled.planDigest) return { schema: "AgentResultV1", status: "rejected", planId, reason: "invalid_confirmation" };
    if (held !== undefined && decision === "approve" && JSON.stringify(await skillsOf(held.direction, held.agentId)) !== JSON.stringify(held.skills)) {
      return { schema: "AgentResultV1", status: "rejected", planId, reason: "generation_conflict", detail: held.direction === "add" ? "The Packages this harness would be given changed after this plan was made. Plan the attach again to see them." : "The Packages this harness holds, or the harnesses that read them from its folder, changed after this plan was made. Plan the detach again to see them." };
    }
    if (held !== undefined && decision === "approve") {
      shown.set(planId, { ...held, applying: true, untilMs: Date.now() + applyingMs });
      // Kept before the attach or detach is applied, so a stop after it lands still settles these Skills at the next start.
      recordAttachFollowUp(database, { planId, agentId: held.agentId, direction: held.direction, skills: held.skills, confirmationContext }, new Date().toISOString());
    }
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
    if (held === undefined) {
      // A repair finishes an attach a stop left staged, so that attach's Skills are added now and named in this answer.
      const agentId = findAttachmentByPlan(database, planId)?.agentId;
      const owed = agentId === undefined ? [] : await settleOwedSkills(agents, packages, database, { agentId, finishedPlanId: planId });
      return result.status === "applied" && owed.length > 0 ? { ...result, skillsAdded: owed } : result;
    }
    if (result.status === "rejected" && result.reason === "generation_conflict") { shown.set(planId, { ...held, applying: false }); clearAttachFollowUp(database, planId); return result; }
    shown.delete(planId);
    if (held.direction === "remove") {
      const answer = result.status === "detached" ? { ...result, skillsRemoved: await removeSkills(agents, packages, database, held.agentId, held.skills, confirmationContext) } : result;
      clearAttachFollowUp(database, planId);
      // A detach ends an attach a stop left staged, which then owes nothing.
      await settleOwedSkills(agents, packages, database, { agentId: held.agentId, finishedPlanId: planId });
      return answer;
    }
    if (result.status !== "applied") { await settleOwedSkills(agents, packages, database, { agentId: held.agentId, finishedPlanId: planId }); return result; }
    const skillsAdded = await addSkills(agents, packages, database, held.agentId, held.skills, confirmationContext);
    clearAttachFollowUp(database, planId);
    return { ...result, skillsAdded: [...skillsAdded, ...await settleOwedSkills(agents, packages, database, { agentId: held.agentId, finishedPlanId: planId })] };
  };

  // A plan's approval runs once at a time: the same confirmation sent again while it runs, from a second window or client, is told its answer.
  const running = new Map<string, { readonly planDigest: string; readonly answer: Promise<AgentResultV1> }>();
  const approve = (planId: string, planDigest: string, decision: "approve" | "deny", confirmationContext: string, apply: (planDigest: string) => Promise<AgentResultV1>): Promise<AgentResultV1> => {
    const first = running.get(planId);
    if (first?.planDigest === planDigest) return first.answer;
    const answer = (async () => {
      const confirmed = await confirm(planId, planDigest, decision, confirmationContext);
      return typeof confirmed === "string" ? await applied(planId, await apply(confirmed), confirmationContext) : confirmed;
    })();
    if (first === undefined) {
      running.set(planId, { planDigest, answer });
      const done = (): void => { running.delete(planId); };
      answer.then(done, done);
    }
    return answer;
  };

  return { plan, approve, skillsFor };
};
