import type { DatabaseSync } from "node:sqlite";

export { durationWords } from "../../contracts/trust-types.js";

/**
 * Every trust choice the person can turn on or off, in one place: its label,
 * its default, the levels it can be set at and which way is the looser one.
 * Each enforcement point reads its value through trustValue, never a constant
 * of its own. A default is one line here.
 */
export type TrustKey = keyof typeof TRUST;
export type TrustLevel = "home" | "harness" | "connection" | "schedule";
export type TrustValue = boolean | number | null;
type Definition = {
  readonly label: string;
  /** A switch is on or off; a duration is milliseconds or null for Never; a count is a number or null for no limit. */
  readonly kind: "switch" | "duration" | "count";
  readonly value: TrustValue;
  readonly levels: readonly TrustLevel[];
  /** Which change gives less protection: a switch turned off (or on), a longer or a shorter time, a higher limit. */
  readonly looser: "off" | "on" | "longer" | "shorter" | "none";
  /** Owned by the Connect window, which alone can ask macOS: shown here, kept there. */
  readonly window?: true;
  /** The shortest and longest value a duration or count may take, when it differs from 1 second to 366 days, or 1 to 1000. */
  readonly min?: number;
  readonly max?: number;
  /** A duration or count that always has a value: Never or no limit is not offered. */
  readonly required?: true;
  /** One line under the label that says what the choice does, when the label alone does not. */
  readonly help?: string;
};

const minutes = 60_000;
export const TRUST = {
  allow_all: { label: "Never ask, allow everything", help: "Every harness and Connect's own tools run without asking you. Each call still shows in Activity.", kind: "switch", value: false, levels: ["home"], looser: "on" },
  ask_changes: { label: "Ask before a tool changes something", kind: "switch", value: true, levels: ["home", "harness"], looser: "off" },
  ask_deletes: { label: "Ask before a tool deletes something", kind: "switch", value: true, levels: ["home", "harness"], looser: "off" },
  ask_shell: { label: "Ask before a harness runs a command", kind: "switch", value: true, levels: ["home", "harness"], looser: "off" },
  ask_network: { label: "Ask before a harness uses the web", kind: "switch", value: true, levels: ["home", "harness"], looser: "off" },
  ask_mcp: { label: "Ask before a harness uses its other tools", kind: "switch", value: true, levels: ["home", "harness"], looser: "off" },
  touch_id: { label: "Touch ID for approvals", kind: "switch", value: false, levels: ["home"], looser: "off", window: true },
  press_for_yes: { label: "A yes needs your own click or key", kind: "switch", value: false, levels: ["home"], looser: "off" },
  approve_from_notification: { label: "Approve from the notification", kind: "switch", value: true, levels: ["home"], looser: "on" },
  approve_in_client: { label: "This harness may ask you in its own window", help: "A harness can then say yes itself in its own prompt, so turn this on only for one you trust. When a delete, one of your ask rules or Enclavis chat asks, it still asks here.", kind: "switch", value: false, levels: ["harness"], looser: "on" },
  window_for_power: { label: "Turning on schedules, webhooks and events needs this window", kind: "switch", value: false, levels: ["home"], looser: "off" },
  logins_allow_all: { label: "Allow all logins", help: "Every harness may use every saved login without asking you. Each use still shows in Activity, and the login itself never reaches the harness.", kind: "switch", value: false, levels: ["home"], looser: "on" },
  hold_sends: { label: "Hold before sending", kind: "switch", value: false, levels: ["home", "harness", "connection"], looser: "off" },
  hold_time: { label: "A held send waits for", kind: "duration", value: 8_000, levels: ["home"], looser: "shorter" },
  review_built_tools: { label: "Review before a built tool goes live", kind: "switch", value: false, levels: ["home", "harness"], looser: "off" },
  end_allow_on_change: { label: "End Always allow when a built tool changes", kind: "switch", value: false, levels: ["home"], looser: "off" },
  ask_scheduled_runs: { label: "Ask on scheduled runs", kind: "switch", value: true, levels: ["home", "harness", "schedule"], looser: "off" },
  confirm_triggers: { label: "Confirm before a schedule or webhook trigger turns on", kind: "switch", value: false, levels: ["home", "harness"], looser: "off" },
  enclavis_chat_reads: { label: "Enclavis chat can use this Mac's tools", kind: "switch", value: true, levels: ["home"], looser: "on" },
  ask_to_connect: { label: "Harnesses can ask you to connect a service", kind: "switch", value: true, levels: ["home", "harness"], looser: "on" },
  copilot_sign_in: { label: "Sign in to GitHub Copilot through Connect", help: "GitHub's terms do not cover a Copilot plan in other apps. Connect signs in as the Copilot command line tool does.", kind: "switch", value: false, levels: ["home"], looser: "on" },
  muse_code_sign_in: { label: "Sign in to Muse Code through Connect", help: "Meta's terms do not allow a Muse Code plan or its sign in outside the Muse Code command line tool.", kind: "switch", value: false, levels: ["home"], looser: "on" },
  antigravity_sign_in: { label: "Sign in to Antigravity through Connect", help: "Google's terms forbid using this sign in elsewhere. Google has suspended even paid accounts for it.", kind: "switch", value: false, levels: ["home"], looser: "on" },
  code_mode_changes: { label: "Code mode may change things directly", kind: "switch", value: true, levels: ["home", "harness"], looser: "on" },
  code_surface: { label: "Harnesses reach tools through code", help: "They see a short tool list and run your other tools from a small program. Off lists every tool to them, beside the tools folder.", kind: "switch", value: true, levels: ["home", "harness"], looser: "none" },
  idle_access_end: { label: "Tool access ends after a time without use", kind: "duration", value: null, levels: ["home", "harness", "connection"], looser: "longer" },
  always_allow_lifetime: { label: "Always allow lasts", kind: "duration", value: null, levels: ["home", "harness"], looser: "longer" },
  approval_expiry: { label: "A waiting approval lasts", kind: "duration", value: 15 * minutes, levels: ["home"], looser: "longer" },
  pass_lifetime: { label: "A harness's pass to Connect lasts", kind: "duration", value: 5 * minutes, levels: ["home"], looser: "longer", min: 3 * minutes, max: 24 * 60 * minutes, required: true },
  run_time: { label: "A built tool run may take", kind: "duration", value: 5 * minutes, levels: ["home", "harness"], looser: "longer", min: 10_000, max: 60 * minutes, required: true },
  tool_files: { label: "Files a built tool may hold", kind: "count", value: 4096, levels: ["home", "harness"], looser: "longer", min: 1, max: 4096, required: true },
  tool_size: { label: "Size a built tool may reach", kind: "count", value: 16384, levels: ["home", "harness"], looser: "longer", min: 32, max: 16384, required: true },
  data_size: { label: "Data a built tool may keep", kind: "count", value: 1024, levels: ["home", "harness"], looser: "longer", min: 1, max: 65536, required: true },
  webhooks_from_internet: { label: "Webhooks from the internet", kind: "switch", value: true, levels: ["home"], looser: "on" },
  webhook_secret_lifetime: { label: "A webhook or event secret lasts", kind: "duration", value: null, levels: ["home"], looser: "longer" },
  event_size: { label: "Size of one event a built tool sends", kind: "count", value: 250, levels: ["home", "harness"], looser: "longer", min: 1, max: 256, required: true },
  events_per_run: { label: "Events one built tool run may send", kind: "count", value: 100, levels: ["home", "harness"], looser: "longer", min: 1, max: 1000, required: true },
  event_trigger_runs: { label: "Runs events may start in an hour", kind: "count", value: null, levels: ["home", "harness", "schedule"], looser: "longer", max: 10000 },
  subscription_lifetime: { label: "A harness's event subscription lasts at most", kind: "duration", value: 7 * 24 * 60 * minutes, levels: ["home", "harness"], looser: "longer", min: minutes, max: 30 * 24 * 60 * minutes, required: true },
  token_lifetime: { label: "A harness token lasts at most", kind: "duration", value: null, levels: ["home", "harness"], looser: "longer", min: minutes },
  running_call_limit:{ label: "Limit on running calls per harness", kind: "count", value: null, levels: ["home", "harness"], looser: "longer" },
  memory_use: { label: "Brain gives harnesses what it knows", help: "Off sends no notes from Brain to this harness. Brain can still learn.", kind: "switch", value: true, levels: ["home", "harness"], looser: "none" },
  memory_learn: { label: "Brain learns from harness chats", help: "Off keeps these chats private. Brain learns nothing from them.", kind: "switch", value: true, levels: ["home", "harness"], looser: "none" },
  brain_cloud_sync: { label: "Sync Brain with Enclavis", help: "Everything Brain knows and the chats it learned from go to your Enclavis team, and what Enclavis learns comes back. Off sends and takes nothing, and on again picks up where it left off.", kind: "switch", value: true, levels: ["home"], looser: "none" },
  memory_spend: { label: "Brain may spend per day, in cents", help: "Counts only model calls paid as you go. Calls on a plan are free here. Past this, Brain stops learning until tomorrow. Harnesses still get what it knows.", kind: "count", value: 100, levels: ["home"], looser: "longer", min: 1, max: 100000 },
  notify_approvals: { label: "Notify me when a harness asks", kind: "switch", value: true, levels: ["home"], looser: "none" },
  notify_needs: { label: "Notify me when something needs me", kind: "switch", value: true, levels: ["home"], looser: "none" },
} as const satisfies Record<string, Definition>;

/** The three starting points on the Trust page. A preset sets the home level only. */
export const TRUST_PRESETS = {
  free: { allow_all: true, ask_changes: false, ask_deletes: false, ask_shell: false, ask_network: false, ask_mcp: false, hold_sends: false, review_built_tools: false, end_allow_on_change: false, ask_scheduled_runs: false, confirm_triggers: false, code_mode_changes: true },
  ask_on_changes: { allow_all: false, ask_changes: true, ask_deletes: true, ask_shell: true, ask_network: true, ask_mcp: true, hold_sends: false, review_built_tools: false, end_allow_on_change: false, ask_scheduled_runs: true, confirm_triggers: false, code_mode_changes: true },
  strict: { allow_all: false, ask_changes: true, ask_deletes: true, ask_shell: true, ask_network: true, ask_mcp: true, hold_sends: true, review_built_tools: true, end_allow_on_change: true, ask_scheduled_runs: true, confirm_triggers: true, code_mode_changes: false },
} as const satisfies Record<string, Partial<Record<TrustKey, TrustValue>>>;
export type TrustPreset = keyof typeof TRUST_PRESETS;

/** Where one read is made: the harness, connection and schedule it is for, when there is one. */
export type TrustPlace = { readonly agentId?: string; readonly connectionId?: string; readonly scheduleId?: string };
type Row = { scope: string; origin: "person" | "harness"; value_json: string; note: string | null };

/* The most specific choice wins, and a person's own choice for a harness wins over what the harness's own setting says. */
const order = (place: TrustPlace): readonly (readonly [string, Row["origin"]])[] => [
  ...(place.scheduleId === undefined ? [] : [[`schedule:${place.scheduleId}`, "person"] as const]),
  ...(place.connectionId === undefined ? [] : [[`connection:${place.connectionId}`, "person"] as const]),
  ...(place.agentId === undefined ? [] : [[`harness:${place.agentId}`, "person"] as const, [`harness:${place.agentId}`, "harness"] as const]),
  ["home", "person"],
];

const rows = (db: DatabaseSync, key: TrustKey): readonly Row[] => db.prepare("SELECT scope, origin, value_json, note FROM trust_settings WHERE key = ?").all(key) as Row[];

/** The value in force for one key at one place, and where it came from. */
export const trustChoice = (db: DatabaseSync, key: TrustKey, place: TrustPlace = {}): { readonly value: TrustValue; readonly scope?: string; readonly origin?: Row["origin"]; readonly note?: string } => {
  const found = rows(db, key);
  for (const [scope, origin] of order(place)) {
    const row = found.find((item) => item.scope === scope && item.origin === origin);
    if (row !== undefined) return { value: JSON.parse(row.value_json) as TrustValue, scope, origin, ...(row.note === null ? {} : { note: row.note }) };
  }
  return { value: TRUST[key].value };
};

/** The one read every enforcement point calls. */
export const trustValue = (db: DatabaseSync, key: TrustKey, place: TrustPlace = {}): TrustValue => trustChoice(db, key, place).value;
export const trustOn = (db: DatabaseSync, key: TrustKey, place: TrustPlace = {}): boolean => trustValue(db, key, place) === true;
/** A duration or count in force, or undefined for Never or no limit. */
export const trustAmount = (db: DatabaseSync, key: TrustKey, place: TrustPlace = {}): number | undefined => { const value = trustValue(db, key, place); return typeof value === "number" ? value : undefined; };

/** The kinds of a harness's own tool call that ask, and the trust key for each. A read has none. */
export const HARNESS_ASKS = { change: "ask_changes", delete: "ask_deletes", shell: "ask_shell", network: "ask_network", mcp: "ask_mcp" } as const satisfies Record<string, TrustKey>;
export type HarnessAskKind = keyof typeof HARNESS_ASKS;

/**
 * Whether the owner's own settings let a harness's own call of this kind run with no ask: the
 * global switch, or the owner's choice for this harness, then at home. What the harness's own
 * setting says does not count, since this answer skips the harness's own prompt. A read the
 * harness asks about runs with no ask only under the global switch.
 */
export const harnessAskAllowed = (db: DatabaseSync, agentId: string, kind: HarnessAskKind | "read"): boolean => {
  if (trustOn(db, "allow_all")) return true;
  if (kind === "read") return false;
  const key = HARNESS_ASKS[kind];
  const own = rows(db, key).filter((row) => row.origin === "person");
  const row = own.find((item) => item.scope === `harness:${agentId}`) ?? own.find((item) => item.scope === "home");
  return (row === undefined ? TRUST[key].value : JSON.parse(row.value_json) as TrustValue) === false;
};

/** Why a plan sign in whose provider's terms do not cover Connect is closed, and how the owner opens it, while its switch is off. */
export const closedSignIn = (db: DatabaseSync, plan: { readonly product: string; readonly ownerSwitch?: "copilot_sign_in" | "muse_code_sign_in" | "antigravity_sign_in" } | undefined): { readonly cause: string; readonly fix: string } | undefined =>
  plan?.ownerSwitch === undefined || trustOn(db, plan.ownerSwitch) ? undefined
    : { cause: `${plan.product} sign in is off. ${TRUST[plan.ownerSwitch].help}`, fix: `Turn on "${TRUST[plan.ownerSwitch].label}" in Trust in the Connect window if you accept that.` };

/** Only the runner's actual request object carries authority. A matching client request id cannot claim it. */
export const scheduledCalls = new WeakMap<object, { readonly scheduleId: string; readonly runId?: number; readonly current: () => boolean }>();

/** The harness behind one attachment, so a call reads its harness's choices. */
export const trustPlaceFor = (db: DatabaseSync, attachmentId: string | undefined, more: Omit<TrustPlace, "agentId"> = {}): TrustPlace => {
  const row = attachmentId === undefined ? undefined : db.prepare("SELECT agent_id FROM attachments WHERE attachment_id = ?").get(attachmentId) as { agent_id: string } | undefined;
  return { ...more, ...(row === undefined ? {} : { agentId: row.agent_id }) };
};

/** Whether a value fits its key. A duration is a whole number of milliseconds up to a year; a count is 1 to 1000; a key may set its own bounds. */
export const validTrustValue = (key: TrustKey, value: unknown): value is TrustValue => {
  const kind = TRUST[key].kind;
  if (kind === "switch") return typeof value === "boolean";
  const definition: Definition = TRUST[key];
  if (value === null) return definition.required !== true;
  const [min, max] = kind === "duration" ? [definition.min ?? 1_000, definition.max ?? 366 * 24 * 60 * minutes] : [definition.min ?? 1, definition.max ?? 1000];
  return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
};

/** Whether changing from one value to another gives less protection. Null is Never or no limit, the longest of all. */
export const loosens = (key: TrustKey, from: TrustValue, to: TrustValue): boolean => {
  const way = TRUST[key].looser;
  if (way === "none" || from === to) return false;
  if (way === "off") return from === true && to === false;
  if (way === "on") return from === false && to === true;
  const size = (value: TrustValue): number => value === null ? Number.POSITIVE_INFINITY : Number(value);
  return way === "longer" ? size(to) > size(from) : size(to) < size(from);
};

const record = (db: DatabaseSync, scope: string, key: TrustKey, value: TrustValue | undefined, origin: string, note: string | undefined, at: string): void => {
  db.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES (?, ?, ?, ?, ?, ?)").run(scope, key, value === undefined ? "\"inherit\"" : JSON.stringify(value), origin, note ?? null, at);
};

/** The person's own choice at one level. Undefined clears it, so the level below, or the harness's own setting, applies again. */
export const setTrust = (db: DatabaseSync, scope: string, key: TrustKey, value: TrustValue | undefined, at: string, origin: "person" | "preset" = "person"): void => {
  if (value === undefined) db.prepare("DELETE FROM trust_settings WHERE scope = ? AND key = ? AND origin = 'person'").run(scope, key);
  else db.prepare("INSERT INTO trust_settings (scope, key, origin, value_json, note, updated_at) VALUES (?, ?, 'person', ?, NULL, ?) ON CONFLICT (scope, key, origin) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at").run(scope, key, JSON.stringify(value), at);
  record(db, scope, key, value, origin, undefined, at);
};

/**
 * What a harness's own setting says, written by Connect when it reads that
 * setting. It never replaces the person's own choice, which is a separate row
 * that wins. Answers whether anything changed.
 */
export const inheritTrust = (db: DatabaseSync, agentId: string, key: TrustKey, value: TrustValue, note: string, at: string): boolean => {
  const scope = `harness:${agentId}`;
  const before = db.prepare("SELECT value_json, note FROM trust_settings WHERE scope = ? AND key = ? AND origin = 'harness'").get(scope, key) as { value_json: string; note: string | null } | undefined;
  if (before !== undefined && before.value_json === JSON.stringify(value) && before.note === note) return false;
  db.prepare("INSERT INTO trust_settings (scope, key, origin, value_json, note, updated_at) VALUES (?, ?, 'harness', ?, ?, ?) ON CONFLICT (scope, key, origin) DO UPDATE SET value_json = excluded.value_json, note = excluded.note, updated_at = excluded.updated_at").run(scope, key, JSON.stringify(value), note, at);
  record(db, scope, key, value, "harness", note, at);
  return true;
};

/** Clears what a harness's own setting said, when it no longer says anything. Answers whether anything changed. */
export const forgetInherited = (db: DatabaseSync, agentId: string, note: string, at: string): boolean => {
  const scope = `harness:${agentId}`;
  const keys = (db.prepare("SELECT key FROM trust_settings WHERE scope = ? AND origin = 'harness'").all(scope) as { key: TrustKey }[]).map((row) => row.key);
  db.prepare("DELETE FROM trust_settings WHERE scope = ? AND origin = 'harness'").run(scope);
  for (const key of keys) record(db, scope, key, undefined, "harness", note, at);
  return keys.length > 0;
};


/** Every stored choice, and the recent changes, for the Trust page and Activity. */
export const listTrustRows = (db: DatabaseSync): readonly { readonly scope: string; readonly key: string; readonly origin: Row["origin"]; readonly value: TrustValue; readonly note?: string; readonly updatedAt: string }[] =>
  (db.prepare("SELECT scope, key, origin, value_json, note, updated_at FROM trust_settings ORDER BY scope, key, origin").all() as Array<Row & { key: string; updated_at: string }>)
    .map((row) => ({ scope: row.scope, key: row.key, origin: row.origin, value: JSON.parse(row.value_json) as TrustValue, ...(row.note === null ? {} : { note: row.note }), updatedAt: row.updated_at }));
export const listTrustChanges = (db: DatabaseSync): readonly { readonly seq: number; readonly scope: string; readonly key: string; readonly value: string; readonly origin: string; readonly note: string | null; readonly at: string }[] =>
  (db.prepare("SELECT seq, scope, key, value_json, origin, note, at FROM trust_changes ORDER BY at DESC, seq DESC LIMIT 500").all() as Array<{ seq: number; scope: string; key: string; value_json: string; origin: string; note: string | null; at: string }>)
    .map((row) => ({ seq: row.seq, scope: row.scope, key: row.key, value: row.value_json, origin: row.origin, note: row.note, at: row.at }));
