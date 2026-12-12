import { toolCallName, toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import type { BuiltToolsReadV1, HarnessTokensV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { ToolCallLogV1 } from "../../../../packages/connect/src/contracts/tool-call-types";
import type { TrustChangeV1, TrustReadV1, TrustSettingV1, TrustValueV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { whenWords } from "./Schedules";
import { choiceAt, PRESETS, words } from "./Trust";

/** One row of the search: a thing it opens, a setting it can turn, or an action it runs. */
export type Found = {
  readonly id: string;
  readonly name: string;
  readonly say?: string;
  readonly icon?: string;
  /** More words the row answers to. They are never shown. */
  readonly also?: string;
  /** Shown before anything is typed. */
  readonly lead?: true;
  /** Runs an action rather than opens a place. */
  readonly run?: true;
  /** Why the row cannot be used here, when it cannot. */
  readonly off?: string;
  /** A switch on the row itself, turned in place. */
  readonly sw?: { readonly on: boolean; readonly disabled?: boolean; readonly set: (on: boolean) => void };
  readonly open: () => void;
};
/** A group by its heading. Groups marked asked show only their lead rows until something is typed. */
export type Group = readonly [label: string, rows: readonly Found[], asked?: boolean];

/** How many rows one group shows, so every group stays in sight. */
const EACH = 6;
const plain = (text: string): string => text.toLowerCase().replace(/[_-]+/g, " ");

/** Every word typed must be somewhere in the row, in any order. Rows whose name starts with the first word come first. */
export const narrow = (groups: readonly Group[], query: string): [string, Found[]][] => {
  const asked = plain(query).split(/\s+/).filter(Boolean);
  const hit = (row: Found) => { const hay = plain(`${row.name}\n${row.say ?? ""}\n${row.also ?? ""}`); return asked.every((word) => hay.includes(word)); };
  const first = (row: Found) => asked.length > 0 && plain(row.name).startsWith(asked[0]!);
  return groups
    .map(([label, rows, only]): [string, Found[]] => [label, asked.length === 0
      ? rows.filter((row) => !only || row.lead).slice(0, EACH)
      : rows.filter(hit).sort((a, b) => Number(first(b)) - Number(first(a))).slice(0, EACH)])
    .filter(([, rows]) => rows.length > 0);
};

type Change = (change: TrustChangeV1, done: string) => void;
const doneWord = (setting: TrustSettingV1, value: TrustValueV1, label: string) => `${setting.label} for ${label}: ${words(setting, value)}.`;

/** Every Permissions setting for every harness, with its switch where it is one, every harness's own Permissions tab, and the presets. */
export const trustRows = (read: TrustReadV1, change: Change, open: (agentId: string | null, key?: string) => void): { settings: Found[]; actions: Found[] } => {
  const at = (setting: TrustSettingV1, scope: string, label: string, agentId: string | null): Found => {
    const choice = choiceAt(read, setting, scope, label);
    const turn = setting.kind === "switch" ? { sw: { on: choice.value === true, set: (on: boolean) => change({ scope, key: setting.key, value: on }, doneWord(setting, on, label)) } } : {};
    return {
      id: `trust:${scope}:${setting.key}`, name: setting.label, icon: "trust", also: "permissions trust",
      say: `Permissions, ${label}${setting.kind === "switch" ? "" : `: ${words(setting, choice.value)}`}`,
      ...(scope === "home" && setting.kind === "switch" && (setting.key === "allow_all" || setting.key === "ask_changes") ? { lead: true as const } : {}),
      ...turn, open: () => open(agentId, setting.key),
    };
  };
  const shared = read.settings.filter((setting) => setting.window === undefined);
  const home = shared.filter((setting) => setting.levels.includes("home")).map((setting) => at(setting, "home", "every harness", null));
  const each = read.harnesses.flatMap((harness) => shared.filter((setting) => setting.levels.includes("harness"))
    .map((setting) => at(setting, `harness:${harness.agentId}`, harness.label, harness.agentId)));
  const tabs: Found[] = read.harnesses.map((harness) => ({ id: `trust-tab:${harness.agentId}`, name: `Edit ${harness.label} permissions`, say: `Permissions, ${harness.label}`, icon: "trust", also: "settings change trust", open: () => open(harness.agentId) }));
  const presets: Found[] = read.presets.map((preset) => {
    const name = PRESETS[preset] ?? preset;
    return { id: `preset:${preset}`, name: `Use preset ${name}`, say: "Permissions, every harness", icon: "trust", run: true, also: "permissions preset trust", open: () => change({ preset }, `${name} is set for every harness.`) };
  });
  return { settings: [...home, ...each], actions: [...tabs, ...presets] };
};

const STATUS: Record<string, string> = { proposed: "waits for you", live: "live", declined: "declined", retired: "retired", paused: "paused" };

/** Built tools by name, and each schedule or trigger by its tool and its timetable. */
export const builtRows = (read: BuiltToolsReadV1, open: (tool: string) => void): { tools: Found[]; timed: Found[] } => {
  const names = [...new Set(read.tools.map((tool) => tool.name))];
  const tools = names.map((name): Found => {
    const versions = read.tools.filter((tool) => tool.name === name);
    const shown = versions.find((tool) => tool.status === "live") ?? versions[versions.length - 1]!;
    return { id: `built:${name}`, name: toolWords(name), say: `Built tool, ${STATUS[shown.status] ?? shown.status}`, icon: "tools", also: `${name} ${shown.description ?? ""}`, open: () => open(name) };
  });
  const timed = read.schedules.filter((item) => item.status !== "removed" && item.status !== "declined").map((item): Found => {
    const trigger = item.when.kind === "webhook" || item.when.kind === "event";
    return {
      id: `timed:${item.scheduleId}`, name: `${toolWords(item.tool)}: ${whenWords(item)}`,
      say: `${trigger ? "Trigger" : "Schedule"} as ${item.agentLabel}, ${STATUS[item.status] ?? item.status}`, icon: "calendar",
      also: `${item.tool} ${trigger ? "trigger" : "schedule"}`, open: () => open(item.tool),
    };
  });
  return { tools, timed };
};

/** Each harness's named tokens. */
export const tokenRows = (reads: readonly { label: string; read: HarnessTokensV1 }[], open: (agentId: string, tokenId: string) => void): Found[] =>
  reads.flatMap(({ label, read }) => read.tokens.map((token): Found => ({ id: `token:${token.tokenId}`, name: token.name, say: `Token for ${label}`, icon: "key", also: "token", open: () => open(read.agentId, token.tokenId) })));

const OUTCOME: Record<string, string> = { succeeded: "done", failed: "failed", waiting_for_approval: "waiting for you", denied: "not run", effect_unknown: "unknown", running: "running" };

/** The newest tool calls, each landing on its row in Activity. */
export const callRows = (log: ToolCallLogV1, open: (invocationId: string) => void): Found[] =>
  log.entries.map((entry): Found => ({
    id: `call:${entry.invocationId}`, name: toolCallName(entry.tool), say: entry.trust ? `Activity, changed by ${entry.agent.label}` : `Activity, ${entry.agent.label}, ${OUTCOME[entry.outcome] ?? entry.outcome}`,
    icon: "activity", also: `activity call ${entry.account?.label ?? ""} ${entry.invocationId}`, open: () => open(entry.invocationId),
  }));
