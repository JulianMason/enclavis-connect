import type { UsageCallV1, UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";
import { letterFace } from "../data/agents";
import { homeMarks } from "../data/world";
import type { SectionKey, Thing, World } from "../data/types";

/* What a circle has on its face: the marks themselves, over the count and
   the name, so every circle reads as one stack.

   Ruled on 2026-08-27, after both answers were built and looked at: a count
   alone says how many, the marks say which, which is what somebody is looking
   for. Since 2026-11-12 the count stays under the marks, so a circle with
   marks and a circle without them still read the same way.

   Ruled on 2026-11-14: every circle shows its marks the same way. Three at
   most, the ones used last first, then "+N" for the rest in the same row at
   the same size. A thing with no mark wears two letters of its name in that
   size, so one plain tile never pushes the row back to the icon. */
export const FACE_MARKS = 3;

/** The newest use of each thing, by name, read off the calls the daemon
 *  reported. Lower is more recent; a thing nobody used has no entry. */
export type Recency = ReadonlyMap<string, number>;

const usedBy = (world: World, call: UsageCallV1): readonly string[] => {
  const names: string[] = [];
  const connectionId = call.connection?.connectionId;
  for (const thing of world.models.marks) {
    if (connectionId !== undefined && thing.usageControl?.kind === "provider" && thing.usageControl.connectionIds.includes(connectionId)) names.push(thing.name);
  }
  for (const thing of world.connections.marks) {
    if (connectionId !== undefined && thing.usageControl?.kind === "connection" && thing.usageControl.connectionId === connectionId) names.push(thing.name);
  }
  for (const thing of world.agents.marks) {
    if (thing.agentControl?.attachmentId === call.agent.attachmentId) names.push(thing.name);
  }
  return names;
};

/** Ranks things by their newest call: running calls first, then the latest
 *  calls, newest first. Skills have no record of use, so they keep the order
 *  they were added in. */
export const recencyOf = (world: World, usage: UsageSnapshotV1 | undefined): Recency => {
  const rank = new Map<string, number>();
  if (usage === undefined) return rank;
  const report = usage.windows.days30;
  for (const call of [...report.running, ...report.calls]) {
    for (const name of usedBy(world, call)) if (!rank.has(name)) rank.set(name, rank.size);
  }
  return rank;
};

/** What a circle wears: up to three marks and how many more there are, or
 *  nothing, which means the icon of its section. A set with nothing in it
 *  wears the icon. Skills wear the icon unless a skill's package drew a mark. */
export const faceOf = (world: World, key: SectionKey, recency: Recency): { readonly shown: readonly Thing[]; readonly rest: number } | undefined => {
  const all = homeMarks(world, key);
  if (all.length === 0) return undefined;
  if (key === "skills" && !all.some((item) => !!item.mark || !!item.logo)) return undefined;
  const order = (item: Thing) => recency.get(item.name) ?? Number.MAX_SAFE_INTEGER;
  const ordered = all.map((item, added) => ({ item, added })).sort((a, b) => order(a.item) - order(b.item) || a.added - b.added).map(({ item }) => item);
  const shown = ordered.slice(0, FACE_MARKS).map((item) => item.mark || item.logo || item.letters ? item : { ...item, letters: letterFace(item.name) });
  return { shown, rest: all.length - shown.length };
};
