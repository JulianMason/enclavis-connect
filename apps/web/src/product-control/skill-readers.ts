import { listed } from "../data/say";
import type { PackageHarness, Thing } from "../data/types";
import type { ProductIntent } from "./Ceremony";
import { packageBusy } from "./package-truth";

/* ==================== which harnesses see a Skill ====================

   A Skill is turned on for a harness by writing it into that harness's own
   folder, and some harnesses also read another harness's folder. So the owner
   is told who will see it before they confirm, from the plan Connect froze,
   and who sees it after, from what Connect wrote. A harness that sees it
   through a folder it shares is named in Connect's own plain line, once. */

type PackageIntent = Extract<ProductIntent, { kind: "package_action" }>;

const nameOf = (intent: PackageIntent, agentId: string | undefined): string | undefined => intent.harnesses?.find((harness) => harness.agentId === agentId)?.name;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((line): line is string => typeof line === "string") : [];
/** The harnesses the plan writes a copy for, by name, in the order Connect froze them. */
const gettersOf = (intent: PackageIntent, plan: unknown): string[] => {
  const targets = (plan as { projectionTargets?: unknown } | undefined)?.projectionTargets;
  const ids = Array.isArray(targets) ? targets.flatMap((target: { consumerAttachmentGenerations?: { attachmentId?: unknown }[] }) => (target.consumerAttachmentGenerations ?? []).map((consumer) => consumer.attachmentId)) : [];
  return [...new Set(ids.flatMap((id) => { const name = typeof id === "string" ? nameOf(intent, id) : undefined; return name === undefined ? [] : [name]; }))];
};
/** Harnesses that read a folder the plan writes without a copy of their own, by name. */
const readersOf = (plan: unknown, getters: readonly string[]): string[] => {
  const targets = (plan as { projectionTargets?: unknown } | undefined)?.projectionTargets;
  const names = Array.isArray(targets) ? targets.flatMap((target: { alsoSeenBy?: unknown }) => Array.isArray(target.alsoSeenBy) ? target.alsoSeenBy.map((reader: { displayName?: unknown }) => reader.displayName) : []) : [];
  return [...new Set(names.filter((name): name is string => typeof name === "string" && !getters.includes(name)))];
};
/** Connect's own lines about shared folders, or the same thing said from the folders it froze when it sent none. */
const sharedLines = (notes: string[], plan: unknown, getters: readonly string[]): string[] => {
  if (notes.length) return notes;
  const readers = readersOf(plan, getters);
  return readers.length ? [`${listed(readers)} also ${verb(readers, "sees", "see")} this Skill.`] : [];
};
const holdersOf = (intent: PackageIntent): string[] => (intent.harnesses ?? []).filter((harness) => harness.copy !== "none").map((harness) => harness.name);
const verb = (names: readonly string[], one: string, many: string): string => names.length === 1 ? one : many;

/** What pressing one harness on a Skill row asks Connect to do, or the plain reason it cannot yet. */
export const harnessChange = (thing: Thing, harness: PackageHarness, on: boolean): { readonly intent: PackageIntent } | { readonly why: string } => {
  const control = thing.packageControl;
  if (control === undefined) return { why: "Connect does not manage this Skill, so it cannot change who gets it." };
  const all = control.harnesses ?? [];
  const base = { kind: "package_action", packageId: control.packageId, revision: control.revision, label: control.label ?? thing.name, license: control.license, source: control.source, desiredState: control.desiredState, harnesses: all } as const;
  const lifecycle = control.lifecycleState;
  if (packageBusy(lifecycle)) return { why: "A change to it is still running. Wait for it to finish, then try again." };
  if (lifecycle === "recovery_required") return { why: control.trouble ?? "A change stopped part way. Select Recover to finish it or put it back." };
  if (on) {
    if (lifecycle === "disabled" || lifecycle === "failed") return { intent: { ...base, command: "enable", target: harness.agentId } };
    return { why: `${harness.name} does not have it. Turn the switch off, then on again, and every attached harness that reads Skills gets it, ${harness.name} too.` };
  }
  if (lifecycle !== "enabled") return { why: control.trouble ?? `${harness.name} has nothing to take out.` };
  const keepers = all.filter((other) => other.agentId !== harness.agentId && other.copy !== "none");
  if (keepers.length === 0) return { intent: { ...base, command: "disable" } };
  if (keepers.length === 1) return { intent: { ...base, command: "retarget", target: keepers[0]!.agentId } };
  return { why: "Connect can take it from one harness only while one other harness keeps it. Turn the switch off to take it from all of them." };
};

/** The title of a change that keeps a Skill in one harness. */
export const keepTitle = (intent: PackageIntent): string => `Keep ${intent.label} only in ${nameOf(intent, intent.target) ?? "one harness"}`;

/** Who will see the Skill if the owner confirms this plan. */
export const seesBefore = (intent: PackageIntent, plan: unknown): string[] => {
  const notes = strings((plan as { notes?: unknown } | undefined)?.notes);
  const holders = holdersOf(intent);
  if (intent.command === "disable") return holders.length ? [`${listed(holders)} ${verb(holders, "loses", "lose")} it.`] : ["No harness has it now, so nothing is taken out."];
  const getters = gettersOf(intent, plan);
  if (intent.command === "retarget") {
    const losing = holders.filter((name) => !getters.includes(name));
    return [`${listed(getters)} ${verb(getters, "keeps", "keep")} it.`, ...(losing.length ? [`${listed(losing)} ${verb(losing, "loses", "lose")} it.`] : []), ...sharedLines(notes, plan, getters)];
  }
  if (!getters.length) return ["No attached harness reads Skills yet, so none gets it. Attach one, then turn it on again."];
  const asked = nameOf(intent, intent.target);
  return [`${listed(getters)} ${verb(getters, "gets", "get")} it.`, ...(asked && getters.length > 1 ? [`Connect turns it on for every attached harness that reads Skills, not only ${asked}.`] : []), ...sharedLines(notes, plan, getters)];
};

/** Who sees the Skill now that Connect applied the plan, with Connect's own lines about shared folders. */
export const seesAfter = (intent: PackageIntent, plan: unknown, result: unknown): string[] => {
  const notes = strings((result as { notes?: unknown } | undefined)?.notes);
  if (intent.command === "disable") return ["No harness has it now."];
  const getters = gettersOf(intent, plan);
  const shared = sharedLines(notes, plan, getters);
  if (!getters.length) return shared;
  return [intent.command === "retarget" ? `Only ${listed(getters)} ${verb(getters, "has", "have")} it now.` : `${listed(getters)} ${verb(getters, "has", "have")} it now.`, ...shared];
};
