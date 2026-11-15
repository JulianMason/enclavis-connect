import { listed } from "../data/say";

/* ============ the Skills an attach gives and a detach takes ============

   Attaching a harness also gives it every Skill the owner has on, in the same
   approval, and detaching takes those copies out again. So the plan names
   those Skills before the owner confirms, and the result says where each one
   went or came out of, or why Connect left it, in Connect's own words. */

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
const labelOf = (entry: Record<string, unknown>): string => typeof entry.label === "string" && entry.label.trim() ? entry.label : "a Skill";

/** The Skills the plan gives this harness, one line each. */
export const skillsToGet = (name: string, plan: unknown): string[] => {
  const skills = record(plan).skillsToAdd;
  return Array.isArray(skills) ? skills.map((skill) => `${name} gets ${labelOf(record(skill))}, a Skill you have on.`) : [];
};

/** Where each Skill went, or Connect's reason it did not add one. */
export const skillsGot = (name: string, agentId: string, result: unknown): string[] => {
  const skills = record(result).skillsAdded;
  return Array.isArray(skills) ? skills.flatMap((entry) => {
    const skill = record(entry);
    const label = labelOf(skill);
    if (skill.status === "not_added") return [`Connect did not add ${label}. ${typeof skill.detail === "string" ? skill.detail : "It did not say why."}`];
    const written = Array.isArray(skill.written) ? skill.written.map(record) : [];
    const own = written.filter((copy) => copy.attachmentId === agentId);
    const folders = [...new Set((own.length ? own : written).flatMap((copy) => typeof copy.folder === "string" ? [copy.folder] : []))];
    return [folders.length ? `${name} has ${label} in ${listed(folders)}.` : `${name} has ${label}.`];
  }) : [];
};

/** The Skills the plan takes out of this harness, one line each. */
export const skillsToLose = (name: string, plan: unknown): string[] => {
  const skills = record(plan).skillsToRemove;
  return Array.isArray(skills) ? skills.map((skill) => `${name} loses ${labelOf(record(skill))}, a Skill you have on.`) : [];
};

/** Where each Skill came out of, or Connect's reason it left one in place. */
export const skillsLost = (name: string, agentId: string, result: unknown): string[] => {
  const skills = record(result).skillsRemoved;
  return Array.isArray(skills) ? skills.flatMap((entry) => {
    const skill = record(entry);
    const label = labelOf(skill);
    if (skill.status === "not_removed") return [`Connect left ${label} in place. ${typeof skill.detail === "string" ? skill.detail : "It did not say why."}`];
    const removed = Array.isArray(skill.removed) ? skill.removed.map(record) : [];
    const own = removed.filter((copy) => copy.attachmentId === agentId);
    const folders = [...new Set((own.length ? own : removed).flatMap((copy) => typeof copy.folder === "string" ? [copy.folder] : []))];
    return [folders.length ? `Connect took ${label} out of ${listed(folders)}.` : `${name} no longer has ${label}.`];
  }) : [];
};
