import { listed } from "../data/say";
import type { PackageHarness, Thing } from "../data/types";
import type { ProductIntent } from "./Ceremony";
import { packageBusy } from "./package-truth";

/* ==================== which harnesses see a Skill ====================

   A Skill is turned on for a harness by writing it into that harness's own
   folder, and some harnesses also read another harness's folder. So the owner
   is told who will see it, and in which folder, before they confirm, from the
   plan Connect froze, and who sees it after, from what Connect wrote, took out
   or let go of. A harness that sees it through a folder it shares is named in
   Connect's own plain line, once. */

type PackageIntent = Extract<ProductIntent, { kind: "package_action" }>;
type Copy = { readonly agentId: string; readonly folder: string };

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((line): line is string => typeof line === "string") : [];
const verb = (names: readonly string[], one: string, many: string): string => names.length === 1 ? one : many;
/** Names Connect gave in the plan for harnesses that only share a folder, so no line falls back to an id. */
const sharers = (plan: unknown): Map<string, string> => {
  const targets = record(plan).projectionTargets;
  return new Map(Array.isArray(targets) ? targets.flatMap((target) => Array.isArray(record(target).alsoSeenBy) ? (record(target).alsoSeenBy as unknown[]).flatMap((reader) => {
    const { agentId, displayName } = record(reader);
    return typeof agentId === "string" && typeof displayName === "string" ? [[agentId, displayName] as const] : [];
  }) : []) : []);
};
const namer = (intent: PackageIntent, plan: unknown) => {
  const shared = sharers(plan);
  return (agentId: string | undefined): string => intent.harnesses?.find((harness) => harness.agentId === agentId)?.name ?? (agentId === undefined ? undefined : shared.get(agentId)) ?? "A harness";
};
/** Copies as Connect listed them, each with the harness it is kept for and its folder in short home form. */
const copiesOf = (value: unknown): Copy[] => Array.isArray(value) ? value.flatMap((entry) => {
  const { attachmentId, folder } = record(entry);
  return typeof attachmentId === "string" && typeof folder === "string" ? [{ agentId: attachmentId, folder }] : [];
}) : [];
/** One line per harness, naming every folder of that harness. */
const perHarness = (copies: readonly Copy[], name: (agentId: string) => string, say: (name: string, folders: string, agentId: string) => string): string[] => {
  const folders = new Map<string, string[]>();
  for (const copy of copies) folders.set(copy.agentId, [...new Set([...(folders.get(copy.agentId) ?? []), copy.folder])]);
  return [...folders].map(([agentId, list]) => say(name(agentId), listed(list), agentId));
};
/** The harnesses the plan writes a copy for, by name, in the order Connect froze them. */
const gettersOf = (plan: unknown, name: (agentId: string) => string): string[] => {
  const targets = record(plan).projectionTargets;
  const ids = Array.isArray(targets) ? targets.flatMap((target) => { const consumers = record(target).consumerAttachmentGenerations; return Array.isArray(consumers) ? consumers.map((consumer) => record(consumer).attachmentId) : []; }) : [];
  return [...new Set(ids.filter((id): id is string => typeof id === "string").map(name))];
};
/** Connect's own lines about shared folders, or the same thing said from the folders it froze when it sent none. */
const sharedLines = (notes: string[], plan: unknown, getters: readonly string[]): string[] => {
  if (notes.length) return notes;
  const readers = [...new Set(sharers(plan).values())].filter((reader) => !getters.includes(reader));
  return readers.length ? [`${listed(readers)} also ${verb(readers, "sees", "see")} this Skill.`] : [];
};
const holderIds = (intent: PackageIntent): string[] => (intent.harnesses ?? []).filter((harness) => harness.copy !== "none").map((harness) => harness.agentId);
const losing = (name: string, folders: string) => `${name} loses it. Connect takes out ${folders}.`;

/** What pressing one harness on a Skill row asks Connect to do, or the plain reason it cannot. */
export const harnessChange = (thing: Thing, harness: PackageHarness, on: boolean): { readonly intent: PackageIntent } | { readonly why: string } => {
  const control = thing.packageControl;
  if (control === undefined) return { why: "Connect does not manage this Skill, so it cannot change who gets it." };
  const all = control.harnesses ?? [];
  const base = { kind: "package_action", packageId: control.packageId, revision: control.revision, label: control.label ?? thing.name, license: control.license, source: control.source, desiredState: control.desiredState, harnesses: all, target: harness.agentId } as const;
  const lifecycle = control.lifecycleState;
  if (packageBusy(lifecycle)) return { why: "A change to it is still running. Wait for it to finish, then try again." };
  if (lifecycle === "recovery_required") return { why: control.trouble ?? "A change stopped part way. Select Recover to finish it or put it back." };
  const holders = all.filter((other) => other.copy !== "none").map((other) => other.agentId);
  if (on) {
    if (harness.readsSkills === false) return { why: `${harness.name} cannot read Skills in the version on this Mac, so Connect cannot give it one.` };
    if (harness.readsSkills === undefined) return { why: `Connect does not know which version of ${harness.name} is on this Mac yet, so it cannot tell whether it reads Skills. Try again in a moment.` };
    if (lifecycle === "disabled" || lifecycle === "failed") return { intent: { ...base, command: "enable" } };
    return { intent: { ...base, command: "set_targets", agentIds: [...holders, harness.agentId] } };
  }
  if (lifecycle !== "enabled") return { why: control.trouble ?? `${harness.name} has nothing to take out.` };
  const keepers = holders.filter((agentId) => agentId !== harness.agentId);
  return { intent: keepers.length ? { ...base, command: "set_targets", agentIds: keepers } : { ...base, command: "disable" } };
};

/** The title of a change to who has a copy, said for the harness the owner pressed. */
export const targetsTitle = (intent: PackageIntent): string => {
  const name = namer(intent, undefined)(intent.target);
  return intent.target !== undefined && intent.agentIds?.includes(intent.target) ? `Give ${intent.label} to ${name}` : `Take ${intent.label} from ${name}`;
};

/** Who will see the Skill, and in which folders, if the owner confirms this plan. */
export const seesBefore = (intent: PackageIntent, plan: unknown): string[] => {
  const name = namer(intent, plan);
  const value = record(plan);
  const notes = strings(value.notes);
  const removed = perHarness(copiesOf(value.removedTargets), name, losing);
  if (intent.command === "disable") return removed.length ? removed : ["No harness has it now, so nothing is taken out."];
  const getters = gettersOf(plan, name);
  if (!getters.length && !removed.length) return ["No attached harness reads Skills yet, so none gets it. Attach one, then turn it on again."];
  const had = new Set(holderIds(intent));
  const targets = Array.isArray(value.projectionTargets) ? value.projectionTargets : [];
  const kept = perHarness(copiesOf(targets), name, (who, folders, agentId) => `${who} ${had.has(agentId) ? "keeps" : "gets"} it in ${folders}.`);
  const moves = Array.isArray(value.moves) ? value.moves.flatMap((move) => {
    const { attachmentId, from, to } = record(move);
    return typeof attachmentId === "string" && typeof from === "string" && typeof to === "string" ? [`Connect moves ${name(attachmentId)}'s copy from ${from} to ${to}.`] : [];
  }) : [];
  const asked = intent.command === "enable" && intent.target !== undefined && getters.length > 1 ? [`Connect turns it on for every attached harness that reads Skills, not only ${name(intent.target)}.`] : [];
  return [...(kept.length ? kept : [`${listed(getters)} ${verb(getters, "gets", "get")} it.`]), ...moves, ...removed, ...asked, ...sharedLines(notes, plan, getters)];
};

/** What Connect wrote, took out and let go of, from its result, with its own lines about shared folders. */
export const seesAfter = (intent: PackageIntent, plan: unknown, result: unknown): string[] => {
  const name = namer(intent, plan);
  const value = record(result);
  const notes = strings(value.notes);
  const writtenTo = copiesOf(value.written);
  const written = perHarness(writtenTo, name, (who, folders) => `${who} has it in ${folders}.`);
  const removed = perHarness(copiesOf(value.removed), name, (who, folders) => `Connect took ${who}'s copy out of ${folders}.`);
  const released = perHarness(copiesOf(value.released), name, (who, folders) => `Connect let go of ${who}'s copy in ${folders}. It stays as it is.`);
  if (written.length || removed.length || released.length) return [...written, ...removed, ...released, ...sharedLines(notes, plan, writtenTo.map((copy) => name(copy.agentId)))];
  if (intent.command === "disable") return ["No harness has it now."];
  const getters = gettersOf(plan, name);
  const shared = sharedLines(notes, plan, getters);
  return getters.length ? [`${listed(getters)} ${verb(getters, "has", "have")} it now.`, ...shared] : shared;
};
