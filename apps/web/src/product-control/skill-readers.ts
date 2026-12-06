import { listed } from "../data/say";
import type { PackageHarness, Thing } from "../data/types";
import type { ProductIntent } from "./Ceremony";
import { packageBusy } from "./package-truth";
import { THIS_MAC } from "../data/platform";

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
/** A harness that needs repair gets no new copy until a repair settles, said in Connect's own words, with the Repair that settles it. */
const mend = (harness: PackageHarness): { readonly why: string; readonly repair: ProductIntent } => ({ why: `${harness.name} needs repair. Repair ${harness.name} in Connect, then try again.`, repair: { kind: "agent_action", command: "repair", agentId: harness.agentId, label: harness.name } });

/** What pressing one harness on a Skill row asks Connect to do, or the plain reason it cannot. */
export const harnessChange = (thing: Thing, harness: PackageHarness, on: boolean): { readonly intent: PackageIntent } | { readonly why: string; readonly repair?: ProductIntent } => {
  const control = thing.packageControl;
  if (control === undefined) return { why: "Connect does not manage this Skill, so it cannot change who gets it." };
  const all = control.harnesses ?? [];
  const base = { kind: "package_action", packageId: control.packageId, revision: control.revision, label: control.label ?? thing.name, license: control.license, source: control.source, desiredState: control.desiredState, harnesses: all, target: harness.agentId } as const;
  const lifecycle = control.lifecycleState;
  if (packageBusy(lifecycle)) return { why: "A change to it is still running. Wait for it to finish, then try again." };
  if (lifecycle === "recovery_required") return { why: control.trouble ?? "A change stopped part way. Select Recover to finish it or put it back." };
  const holders = all.filter((other) => other.copy !== "none").map((other) => other.agentId);
  if (on) {
    if (harness.needsRepair) return mend(harness);
    if (harness.readsSkills === false) return { why: `${harness.name} cannot read Skills in the version on ${THIS_MAC}, so Connect cannot give it one.` };
    if (harness.readsSkills === undefined) return { why: `Connect does not know which version of ${harness.name} is on ${THIS_MAC} yet, so it cannot tell whether it reads Skills. Try again in a moment.` };
    if (lifecycle === "disabled" || lifecycle === "failed") return { intent: { ...base, command: "enable" } };
    return { intent: { ...base, command: "set_targets", agentIds: [...holders, harness.agentId] } };
  }
  if (lifecycle !== "enabled") return { why: control.trouble ?? `${harness.name} has nothing to take out.` };
  const keepers = holders.filter((agentId) => agentId !== harness.agentId);
  return { intent: keepers.length ? { ...base, command: "set_targets", agentIds: keepers } : { ...base, command: "disable" } };
};

/** The owner's answer to a copy they changed after Connect wrote it: keep the edit, and Connect lets go of that copy, or have Connect write its own copy back over it. */
export const settleEdit = (thing: Thing, harness: PackageHarness, keep: boolean): { readonly intent: PackageIntent } | { readonly why: string; readonly repair?: ProductIntent } => {
  const control = thing.packageControl;
  if (control === undefined) return { why: "Connect does not manage this Skill, so it cannot settle the copy." };
  if (packageBusy(control.lifecycleState)) return { why: "A change to it is still running. Wait for it to finish, then try again." };
  const all = control.harnesses ?? [];
  const base = { kind: "package_action", packageId: control.packageId, revision: control.revision, label: control.label ?? thing.name, license: control.license, source: control.source, desiredState: control.desiredState, harnesses: all, target: harness.agentId } as const;
  if (keep) return { intent: { ...base, command: "release_copy" } };
  if (!harness.attached) return harness.needsRepair ? mend(harness) : { why: `Connect writes its copy only for an attached harness. Attach ${harness.name}, then try again.` };
  if (control.lifecycleState !== "enabled") return { why: control.trouble ?? `Connect writes its copy back only while ${base.label} is on. Turn it on first.` };
  /* A copy a detach left is not one of the harness's copies now, so the harness is named on its own. */
  return { intent: { ...base, command: "set_targets", agentIds: [...new Set([...all.filter((other) => other.copy !== "none").map((other) => other.agentId), harness.agentId])] } };
};

/** The lines Connect wrote into a plan or a result. */
export const planNotes = (plan: unknown): string[] => strings(record(plan).notes);

/** Instead of removing a Package an edited copy holds back: keep the edit, so Connect lets go of that copy, or have Connect write its own copy over it, then remove the Package. Replace needs the harness attached and the Package on. */
export const settleInstead = (intent: PackageIntent, harness: PackageHarness, keep: boolean): PackageIntent | undefined => {
  const { agentIds: _targets, ...base } = intent;
  if (keep) return { ...base, command: "release_copy", target: harness.agentId, thenRemove: true };
  if (!harness.attached || intent.desiredState !== "enabled") return undefined;
  return { ...base, command: "set_targets", target: harness.agentId, agentIds: [...new Set([...holderIds(intent), harness.agentId])], thenRemove: true };
};

/** Attached harnesses that only read a copy this change takes out, so they lose the Skill too unless the owner chooses them as well. */
export const losingReaders = (intent: PackageIntent, plan: unknown): PackageHarness[] => {
  if (intent.command !== "set_targets") return [];
  const removed = record(plan).removedTargets;
  const ids = new Set(Array.isArray(removed) ? removed.flatMap((target) => { const readers = record(target).alsoSeenBy; return Array.isArray(readers) ? readers.map((reader) => record(reader).agentId) : []; }) : []);
  return (intent.harnesses ?? []).filter((harness) => ids.has(harness.agentId) && harness.attached && harness.readsSkills !== false && !intent.agentIds?.includes(harness.agentId));
};

/** The harnesses whose edited copy Connect named in the plan's own notes, so the choices sit with the copies that stop a removal. */
export const heldBack = (intent: PackageIntent, plan: unknown): PackageHarness[] => {
  const notes = planNotes(plan).join(" ");
  return (intent.harnesses ?? []).filter((harness) => [...(harness.edited && harness.copy === "has" && harness.skillRoot ? [harness.skillRoot] : []), ...(harness.kept ?? [])].some((folder) => notes.includes(folder)));
};

/** What an edited copy a detach left on disk is now: on a detached harness it waits there, and on a harness attached again it is the older copy that harness reads. */
export const keptSay = (harness: PackageHarness, label?: string): string => {
  const of = label === undefined ? "" : ` of ${label}`;
  const where = listed([...harness.kept ?? []]);
  return harness.attached
    ? `${harness.name}'s copy${of} in ${where} is one you changed before ${harness.name} was attached again. ${harness.name} reads your edit, and Connect will not update it until you choose.`
    : `${harness.name} is detached. Connect left its copy${of} in ${where} on disk because you changed it, and still manages it.`;
};

/** A copy the owner edited, being written over: the harness had it and keeps it, or a detach left it, and its copy is the edited one. */
const replacing = (intent: PackageIntent): boolean => intent.command === "set_targets" && intent.target !== undefined && intent.agentIds?.includes(intent.target) === true && intent.harnesses?.some((harness) => harness.agentId === intent.target && ((harness.edited === true && harness.copy === "has") || (harness.kept?.length ?? 0) > 0)) === true;

/** The title of a change to who has a copy, said for the harness the owner pressed. */
export const targetsTitle = (intent: PackageIntent): string => {
  const name = namer(intent, undefined)(intent.target);
  if (intent.command === "release_copy") return `Keep your edit to ${intent.label} in ${name}`;
  if (replacing(intent)) return `Replace your edit to ${intent.label} in ${name}`;
  return intent.target !== undefined && intent.agentIds?.includes(intent.target) ? `Give ${intent.label} to ${name}` : `Take ${intent.label} from ${name}`;
};

/** The first line of a change to who has a copy. */
export const targetsSay = (intent: PackageIntent): string => {
  const name = namer(intent, undefined)(intent.target);
  if (intent.command === "release_copy") return `Connect stops managing ${name}'s copy of ${intent.label}, so your edit stays. Connect will not update it or take it out.`;
  if (replacing(intent)) return `Connect writes its own copy of ${intent.label} back over your edit in ${name}'s folder.`;
  return `Connect changes which harnesses have their own copy of ${intent.label}.`;
};

/** Letting go of copies that stopped part way: what Connect said, what it let go of and what it still manages.
 *  A disable that let go of every edited copy and then stopped has nothing left to let go of, so it says the Package's state instead. */
export const partlyReleased = (result: unknown): { readonly say: string; readonly lines: readonly string[]; readonly allReleased: boolean; readonly lifecycle?: string } | null => {
  const value = record(result);
  if (value.status !== "partially_applied") return null;
  const folders = (list: unknown): string[] => Array.isArray(list) ? list.flatMap((entry) => typeof entry === "string" ? [entry] : typeof record(entry).folder === "string" ? [record(entry).folder as string] : []) : [];
  const rest = folders(value.notReleased);
  return {
    say: typeof value.detail === "string" ? value.detail : "Connect let go of some copies but not all of them.",
    lines: [...folders(value.released).map((folder) => `Connect let go of ${folder}. It stays as it is.`), ...rest.map((folder) => `Connect still manages ${folder}. Select Keep my edit again to let go of it.`)],
    allReleased: rest.length === 0,
    ...(typeof value.lifecycleState === "string" ? { lifecycle: value.lifecycleState } : {}),
  };
};

/** Who will see the Skill, and in which folders, if the owner confirms this plan. */
export const seesBefore = (intent: PackageIntent, plan: unknown): string[] => {
  const name = namer(intent, plan);
  const value = record(plan);
  const notes = strings(value.notes);
  const removed = perHarness(copiesOf(value.removedTargets), name, losing);
  if (intent.command === "release_copy") {
    const kept = perHarness(copiesOf(value.releasedTargets), name, (who, folders) => `Connect stops managing ${who}'s copy in ${folders}. It stays as it is, with your changes.`);
    return notes.length ? notes : kept.length ? kept : [`Connect stops managing ${name(intent.target)}'s copy. It stays as it is, with your changes.`];
  }
  if (intent.command === "disable") {
    /* An edited copy is let go of, not taken out; Connect's own note says so, folder by folder. */
    const released = notes.length ? notes : perHarness(copiesOf(value.releasedTargets), name, (who, folders) => `Connect leaves ${who}'s copy in ${folders} in place and stops managing it, because you changed it.`);
    return removed.length || released.length ? [...removed, ...released] : ["No harness has it now, so nothing is taken out."];
  }
  const getters = gettersOf(plan, name);
  /* A Package with no copy left to manage says so in Connect's own note, and the harness toggles on the page give it one. */
  if (!getters.length && !removed.length) return notes.length ? notes : ["No attached harness reads Skills yet, so none gets it. Attach one, then turn it on again."];
  const had = new Set(holderIds(intent));
  const targets = Array.isArray(value.projectionTargets) ? value.projectionTargets : [];
  const kept = perHarness(copiesOf(targets), name, (who, folders, agentId) => `${who} ${had.has(agentId) ? "keeps" : "gets"} it in ${folders}.`);
  const moves = Array.isArray(value.moves) ? value.moves.flatMap((move) => {
    const { attachmentId, from, to } = record(move);
    return typeof attachmentId === "string" && typeof from === "string" && typeof to === "string" ? [`Connect moves ${name(attachmentId)}'s copy from ${from} to ${to}.`] : [];
  }) : [];
  const asked = intent.command === "enable" && intent.target !== undefined && getters.length > 1 ? [`Connect turns it on for every attached harness that reads Skills, not only ${name(intent.target)}.`] : [];
  /* Copies the owner changed that this writes over, each said once here rather than again in Connect's own note. */
  const overwrittenTo = copiesOf(value.overwrittenTargets);
  const overwritten = perHarness(overwrittenTo, name, (who, folders) => `Connect writes its own copy over your changes to ${who}'s copy in ${folders}.`);
  const said = notes.filter((note) => !overwrittenTo.some((copy) => note.includes(copy.folder)));
  return [...(kept.length ? kept : [`${listed(getters)} ${verb(getters, "gets", "get")} it.`]), ...overwritten, ...moves, ...removed, ...asked, ...(notes.length && !said.length ? [] : sharedLines(said, plan, getters))];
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
  /* Letting go writes nothing a harness reads anew, and Connect's own line only says again what the plan said. */
  if (intent.command === "release_copy" && released.length) return released;
  /* Connect's own notes already tell what it let go of, as done, so the copies it let go of are said once. */
  if (written.length || removed.length || released.length) return [...written, ...removed, ...(notes.length ? [] : released), ...sharedLines(notes, plan, writtenTo.map((copy) => name(copy.agentId)))];
  if (intent.command === "disable") return ["No harness has it now."];
  const getters = gettersOf(plan, name);
  const shared = sharedLines(notes, plan, getters);
  return getters.length ? [`${listed(getters)} ${verb(getters, "has", "have")} it now.`, ...shared] : shared;
};
