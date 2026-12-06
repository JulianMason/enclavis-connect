import type { RoomWakeModeV1 } from "@enclavis/connect-sdk/contracts";
import type { EnclavisRoomWakeFinishV1, EnclavisRoomWakeLevelsV1, EnclavisRoomWakeRuleV1, EnclavisRoomWakeWorkV1 } from "../../../contracts/types.js";

// The owner's levels per agent: one pair for teammates, one for their own requests and one per named
// teammate. Only these stored settings and the Account id the room sent with the claim pick a level.
// The room's mode can only lower it, and nothing in the request text or payload can raise it.

type Work = EnclavisRoomWakeWorkV1;
type Finish = EnclavisRoomWakeFinishV1;
type Levels = EnclavisRoomWakeLevelsV1;
export interface RoomWakeAgentLevelsV1 { readonly teammates: Levels; readonly own: Levels; readonly rules: Readonly<Record<string, EnclavisRoomWakeRuleV1>>; readonly teammatesChosen?: true }
export const roomWakeStateVersion = 2;
export const workOrder: readonly Work[] = ["read", "edit", "run", "full"];
const finishes: readonly Finish[] = ["ask", "branch", "merge"];
export const isWork = (value: unknown): value is Work => workOrder.includes(value as Work);
export const isFinish = (value: unknown): value is Finish => finishes.includes(value as Finish);
export const accountIdPattern = /^[A-Za-z0-9._:@-]{1,128}$/;
/** Enclavis takes at most this many named teammate rules per agent in a report. */
export const maxRules = 64;

/** What each agent did before levels existed: Claude Code edited files, Codex edited and ran inside its sandbox. */
const usual = (agentKey: string): Work => agentKey === "codex" ? "run" : "edit";
// Codex's read only sandbox still reads the whole disk, not only the work folder, so no teammates
// level is safe to start from: a teammate's request to Codex waits until the owner chooses one.
// A named teammate's rule is such a choice. Claude Code's teammate read stays in the work folder.
export const teammatesNeedChoice = (agentKey: string, levels: RoomWakeAgentLevelsV1): boolean => agentKey === "codex" && levels.teammatesChosen !== true;
/** With proposals off, teammates only get answers. Own requests keep a branch, as they always did. */
export const defaultLevels = (agentKey: string, proposals = false): RoomWakeAgentLevelsV1 => ({ teammates: { work: proposals ? usual(agentKey) : "read", finish: "ask" }, own: { work: usual(agentKey), finish: "branch" }, rules: {} });

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const levelsOf = (value: unknown, fallback: Levels): Levels => record(value) && isWork(value.work) && isFinish(value.finish) ? { work: value.work, finish: value.finish } : fallback;

/** Reads the stored levels. A file from before levels keeps its proposals switch as the teammates level. */
export const readLevels = (stored: Record<string, unknown>): Record<string, RoomWakeAgentLevelsV1> => {
  if (stored.version !== roomWakeStateVersion || !record(stored.levels)) {
    const allow = record(stored.allow) ? stored.allow : {};
    return Object.fromEntries(Object.keys(allow).map((agentKey) => [agentKey, { ...defaultLevels(agentKey, allow[agentKey] === true), ...(allow[agentKey] === true ? { teammatesChosen: true as const } : {}) }]));
  }
  return Object.fromEntries(Object.entries(stored.levels).map(([agentKey, value]) => {
    const base = defaultLevels(agentKey);
    if (!record(value)) return [agentKey, base];
    const rules = record(value.rules) ? Object.fromEntries(Object.entries(value.rules).flatMap(([accountId, rule]) => record(rule) && accountIdPattern.test(accountId) && typeof rule.name === "string" && isWork(rule.work) && isFinish(rule.finish) ? [[accountId, { accountId, name: rule.name, work: rule.work, finish: rule.finish }]] : [])) : {};
    // A stored teammates default never reaches full access; only a named teammate can.
    const teammates = levelsOf(value.teammates, base.teammates);
    return [agentKey, { teammates: teammates.work === "full" ? { ...teammates, work: "run" } : teammates, own: levelsOf(value.own, base.own), rules, ...(value.teammatesChosen === true ? { teammatesChosen: true as const } : {}) }];
  }));
};

/** The highest level the agent can express at or below the one asked for. */
const fit = (work: Work, works: readonly Work[]): Work => [...workOrder].slice(0, workOrder.indexOf(work) + 1).reverse().find((level) => works.includes(level)) ?? "read";

/** The level for one claimed wake, from the stored settings, the room's mode, the requester's Account id and whether that is the owner. */
export const resolveLevels = (levels: RoomWakeAgentLevelsV1, works: readonly Work[], mode: RoomWakeModeV1 | undefined, accountId: string | undefined, own: boolean): { readonly own: boolean; readonly rule?: EnclavisRoomWakeRuleV1; readonly work: Work; readonly finish: Finish } => {
  const rule = own || accountId === undefined ? undefined : levels.rules[accountId];
  const picked = own ? levels.own : rule ?? levels.teammates;
  // No Project, or a room that says ask, means nothing may change.
  const work = mode === "act" || mode === "propose" ? picked.work : "read";
  return { own, ...(rule === undefined ? {} : { rule }), work: fit(!own && rule === undefined && work === "full" ? "run" : work, works), finish: picked.finish };
};

/** The stored levels as a report names them, with no teammate names. */
export const reportedLevels = ({ teammates, own, rules }: RoomWakeAgentLevelsV1) => ({ teammates: { work: teammates.work, finish: teammates.finish }, own: { work: own.work, finish: own.finish }, rules: Object.values(rules).map(({ accountId, work, finish }) => ({ accountId, work, finish })) });

export const roomWakeLowerIdPattern = /^[0-9a-f]{32}$/;
const agentIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
export interface RoomWakeLowerV1 { readonly lowerId: string; readonly agentKey: string; readonly audience: string; readonly work?: Work; readonly finish?: Finish; readonly pause: boolean }
const lowerKeys = new Set(["schema", "lowerId", "agentId", "audience", "work", "finish", "pause"]);
/** Reads the server's request to lower one agent's level or pause it, or nothing when any part is malformed. */
export const readLower = (value: unknown): RoomWakeLowerV1 | undefined => {
  if (!record(value) || value.schema !== "RoomWakeLevelsLowerV1" || Object.keys(value).some((key) => !lowerKeys.has(key))) return undefined;
  const { lowerId, agentId, audience, work, finish, pause } = value;
  const account = record(audience) && Object.keys(audience).length === 1 && typeof audience.accountId === "string" && accountIdPattern.test(audience.accountId) ? `account:${audience.accountId}` : undefined;
  const group = audience === "teammates" || audience === "own" ? audience : account;
  if (typeof lowerId !== "string" || !roomWakeLowerIdPattern.test(lowerId) || typeof agentId !== "string" || !agentIdPattern.test(agentId) || group === undefined) return undefined;
  if ((work !== undefined && !isWork(work)) || (finish !== undefined && !isFinish(finish)) || (pause !== undefined && pause !== true) || (work === undefined && finish === undefined && pause === undefined)) return undefined;
  return { lowerId, agentKey: agentId, audience: group, ...(work === undefined ? {} : { work }), ...(finish === undefined ? {} : { finish }), pause: pause === true };
};
/** The levels after a lower, nothing when only a pause was asked, or why it is refused. Every value given must be at or below the stored one.
 * A named teammate without a rule is measured against the teammates level, and a rule is made for them only when Connect knows them.
 * An agent with more rules than a report may carry is refused, because the answer must name all its levels.
 * Only a work level the lower changes must be one the agent can do; a stored value it leaves alone never blocks it. */
export const lowerLevels = (current: RoomWakeAgentLevelsV1, lower: RoomWakeLowerV1, known: (accountId: string) => boolean, works: readonly Work[]): Levels | "unknown_teammate" | "too_many_rules" | "would_raise" | "unsupported_level" | undefined => {
  if (Object.keys(current.rules).length > maxRules) return "too_many_rules";
  const accountId = lower.audience.startsWith("account:") ? lower.audience.slice("account:".length) : undefined;
  const rule = accountId !== undefined && Object.hasOwn(current.rules, accountId) ? current.rules[accountId] : undefined;
  const stored = accountId === undefined ? lower.audience === "own" ? current.own : current.teammates : rule ?? current.teammates;
  if (lower.work === undefined && lower.finish === undefined) return undefined;
  if (accountId !== undefined && rule === undefined && !known(accountId)) return "unknown_teammate";
  if (accountId !== undefined && rule === undefined && Object.keys(current.rules).length >= maxRules) return "too_many_rules";
  const work = lower.work ?? stored.work; const finish = lower.finish ?? stored.finish;
  if (workOrder.indexOf(work) > workOrder.indexOf(stored.work) || finishes.indexOf(finish) > finishes.indexOf(stored.finish)) return "would_raise";
  return work !== stored.work && !works.includes(work) ? "unsupported_level" : { work, finish };
};

/** Whether anyone may do more after a change: a higher work or finish level, or a removed rule that sat below the teammates level. */
export const raisesLevels = (before: RoomWakeAgentLevelsV1, after: RoomWakeAgentLevelsV1): boolean => {
  const above = (next: Levels, was: Levels): boolean => workOrder.indexOf(next.work) > workOrder.indexOf(was.work) || finishes.indexOf(next.finish) > finishes.indexOf(was.finish);
  return above(after.teammates, before.teammates) || above(after.own, before.own) || [...new Set([...Object.keys(before.rules), ...Object.keys(after.rules)])].some((id) => above(after.rules[id] ?? after.teammates, before.rules[id] ?? before.teammates));
};

/** Teammates may propose changes when any teammate level lets the agent change files. */
export const allowsProposals = (levels: RoomWakeAgentLevelsV1): boolean => [levels.teammates, ...Object.values(levels.rules)].some((item) => item.work !== "read");

/** The owner's change to one audience, or the plain reason it is refused. Full access and merging need a confirmation. */
export const changeLevels = (current: RoomWakeAgentLevelsV1, works: readonly Work[], agentName: string, audience: string, next: Levels | null, confirmed: boolean, teammateName: (accountId: string) => string | undefined): RoomWakeAgentLevelsV1 | string => {
  const accountId = audience.startsWith("account:") ? audience.slice("account:".length) : undefined;
  if (accountId === undefined && audience !== "teammates" && audience !== "own") return "That is not a group Connect knows.";
  if (next === null) {
    if (accountId === undefined || current.rules[accountId] === undefined) return "There is no rule for that teammate.";
    const { [accountId]: _removed, ...rules } = current.rules;
    return { ...current, rules };
  }
  if (!works.includes(next.work)) return `${agentName} cannot work at that level on this Mac.`;
  if (audience === "teammates" && next.work === "full") return "Full access is only for a teammate you name. Add a rule for that teammate instead.";
  const name = accountId === undefined ? undefined : current.rules[accountId]?.name ?? teammateName(accountId);
  if (accountId !== undefined && name === undefined) return "Connect only knows teammates who have asked your harnesses in a room.";
  if (accountId !== undefined && current.rules[accountId] === undefined && Object.keys(current.rules).length >= maxRules) return `Connect keeps up to ${maxRules} teammate rules for each harness. Remove one first.`;
  const before = accountId !== undefined ? current.rules[accountId] : audience === "own" ? current.own : current.teammates;
  const risky = (next.work === "full" && before?.work !== "full") || (next.finish === "merge" && before?.finish !== "merge");
  if (risky && !confirmed) return "Confirm this level first. In the command line add --yes.";
  if (accountId !== undefined) return { ...current, rules: { ...current.rules, [accountId]: { accountId, name: name!, ...next } } };
  return audience === "own" ? { ...current, own: next } : { ...current, teammates: next };
};
