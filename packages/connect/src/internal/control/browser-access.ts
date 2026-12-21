/*
 * Setup from a browser tab. A tab is not the Connect window, so a change that gives power is refused
 * there with connect_window_required. Two proofs let one tab make setup changes anyway:
 *
 * - The one time link from `enclavis-connect link`, where Connect runs with no window. There the
 *   owner's own command line already stands in for the window (control-server.ts headlessConfirm),
 *   so a tab opened from it may do the same setup changes for a short time.
 * - Approve in the Connect window, where the window runs. One Approve allows the one change the tab
 *   was refused, once.
 *
 * Both are held in memory for the session that redeemed the link, so neither outlives a restart, and
 * neither reaches a device on the local network, an approval, Trust, Touch ID or the app itself.
 * The link also lets the tab pair a phone, as `devices phone pair --confirm` would.
 *
 * A program on this computer, such as `enclavis-connect setup`, asks the same way for the whole set up
 * plan at once (setup-ask.ts). The window shows the same prompt in Connect's own words, and on Approve
 * Connect itself commits exactly what it showed, once. The program only reads the answer.
 * `enclavis-connect delegate` asks the same way for one model delegation (delegation-ask.ts).
 * While the phone remote is on, a paired phone may answer a program's ask too, with a fresh passkey
 * bound to that ask and its plan (phone-program.ts). The first answer wins and the other side clears.
 *
 * Enclavis asks the same way for the owner's decision on a room change (room-wake-decide.ts). The
 * window shows who asked and Connect's own words for the change, and only Approve runs it.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isSea } from "node:sea";
import type { DatabaseSync } from "node:sqlite";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { importWords, planWords } from "./browser-ask-words.js";
import type { CommandResponse } from "./connection-commands.js";
import type { DelegationAskV1 } from "./delegation-ask.js";

/** The setup changes a proved tab may make, each in the words the window and Activity show. */
export const BROWSER_SETUP: Readonly<Record<string, string>> = {
  "browser.setup": "Set up Browser in Google Chrome",
  "browser.open_store": "Open the Browse extension in the Chrome Web Store",
  "connections.add": "Add a model or connection",
  "connections.reauthorize": "Sign in to a connection again",
  "connections.edit": "Change a connection",
  "connections.add_tool_source": "Add a tool source",
  "connections.add_agentcard": "Add an agent card",
  "agents.attach": "Attach a harness",
  "agents.update": "Change a harness",
  "agents.import": "Import from a harness",
  "packages.install": "Add a Package",
  "toolkits.configure": "Change a Toolkit",
};

const fullMs = 15 * 60_000;
const askMs = 5 * 60_000;
/** How long a link's right lasts. A scratch build may shorten it through ENCLAVIS_CONNECT_SCRATCH_BROWSER_ACCESS_MS; nothing lengthens it, and a shipped one never reads it. */
const linkMs = (): number => {
  const asked = isSea() ? 0 : Number(process.env.ENCLAVIS_CONNECT_SCRATCH_BROWSER_ACCESS_MS ?? 0) || 0;
  return asked > 0 ? Math.min(asked, fullMs) : fullMs;
};
/** Where no window can run, the link is the owner's own step, as --confirm is. Touch ID left on keeps the window. */
export const headlessConfirmable = (): boolean => {
  if (!connectEnvironment.headless()) return false;
  try { return lstatSync(join(dataDirectory(), "touch-id-on"), { throwIfNoEntry: false }) === undefined; }
  catch { return false; }
};

type Setup = { readonly actionId: string; readonly digest: string; readonly lines: readonly string[] };
type Ask = Setup & { readonly askId: string; readonly asker: "tab" | "program" | "room"; readonly who?: string; at: number; state: "waiting" | "approved" | "declined" };
/** What a program asks for: Connect's own words for it, and what runs it again on Approve. */
export type ProgramPlan = { readonly digest: string; readonly lines: readonly string[] };
export type ProgramSetup<P extends ProgramPlan = ProgramPlan, A = boolean> = {
  /** Connect's own plan for what the program asked now, or why it cannot ask: a code, or Connect's own reason. */
  readonly name: (asked: A) => Promise<P | string | { readonly refused: string }>;
  /** Commits the approved plan, or nothing when the plan is no longer the one approved, and says in Activity who approved it. A method, so a setup's own plan type fits. */
  run(plan: P, by: string): Promise<unknown>;
  /** Says in Activity that the plan was declined, and by whom. */
  declined(plan: P, by: string): void;
};
type ProgramAsk = Ask & { readonly run: (by: string) => Promise<unknown>; readonly declined: (by: string) => void; readonly from?: string; outcome?: "running" | "done" | "changed"; result?: unknown };
const HERE = process.platform === "darwin" ? "this Mac" : "this computer";
/** Writes one change a program or a paired device (`who`) asked for to Activity, with who answered it: `by` is "in the app" or on which phone. */
export const noteProgramChange = (database: DatabaseSync, label: string, words: string, by: string, at = new Date().toISOString(), answer: "approved" | "declined" = "approved", who = `a program on ${HERE}`): void => {
  database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('program', 'browser_change', ?, 'person', ?, ?)")
    .run(JSON.stringify(label), `${words.slice(0, 200)}. Asked by ${who}, ${answer} by you ${by}`, at);
};
type Plan = { readonly planDigest: string; readonly lines: readonly string[] };
const linked = new Map<string, number>();
/** What each session's prepared plans and import list will do, in the window's words, by plan id or item id. */
const plans = new Map<string, Map<string, Plan>>();
const imports = new Map<string, Map<string, string>>();
const refused = new Map<string, Setup>();
const asks = new Map<string, Ask>();
const roomAsks = new Map<string, Ask & { readonly answer: (outcome: "approved" | "declined") => void }>();
/* ponytail: one program ask at a time, so the prompt the person reads is never swapped under their click. */
let program: ProgramAsk | undefined;
/** The program ask the window approved whose plan changed before it ran, so the window can say Connect changed nothing. */
let changedAsk: string | undefined;
let naming = false;
let windowOpen = (): boolean => false;
let phoneOn = (): boolean => false;
/** The control server says whether the window holds its seat, so a tab knows whether an ask can be answered now. */
export const watchWindow = (open: () => boolean): void => { windowOpen = open; };
/** The phone door says whether a paired phone can answer a program's ask now. */
export const watchPhone = (on: () => boolean): void => { phoneOn = on; };

/*
 * A setup commit, with what it will do. A commit names its plan by id and digest, and the window's words
 * come from the plan Connect sent back for that id with that same digest; an import names the items of
 * the list Connect read. A commit Connect cannot name gets no lines, and so cannot be asked.
 */
const setupCommit = (raw: string, session = ""): Setup | undefined => {
  try {
    const { actionId, operation, input } = JSON.parse(raw) as { actionId?: unknown; operation?: unknown; input?: { decision?: unknown; planId?: unknown; planDigest?: unknown; itemIds?: unknown } };
    if (operation !== "commit" || typeof actionId !== "string" || !Object.hasOwn(BROWSER_SETUP, actionId)) return undefined;
    if (actionId === "browser.setup" || actionId === "browser.open_store") {
      if (actionId === "browser.setup" && (!input || !("browser" in input) || input.browser !== "Google Chrome")) return undefined;
      return { actionId, digest: createHash("sha256").update(raw).digest("hex"), lines: [BROWSER_SETUP[actionId]!] };
    }
    if (actionId !== "agents.import" && input?.decision !== "approve") return undefined;
    const plan = plans.get(session)?.get(String(input?.planId));
    const itemIds = input?.itemIds;
    const items = Array.isArray(itemIds) ? itemIds.map((itemId) => imports.get(session)?.get(String(itemId))) : [];
    const lines = actionId === "agents.import" ? items.every((line): line is string => line !== undefined) ? items : [] : plan?.planDigest === input?.planDigest ? plan?.lines ?? [] : [];
    return { actionId, digest: createHash("sha256").update(raw).digest("hex"), lines };
  } catch { return undefined; }
};

/** Keeps the words for a plan Connect prepared for this tab, or the import list it read for it, from Connect's own answer. */
export const notePlan = (database: DatabaseSync, surfaceSessionId: string, raw: string, answer: CommandResponse): void => {
  if (answer.status !== 200) return;
  try {
    const { actionId, operation } = JSON.parse(raw) as { actionId?: unknown; operation?: unknown };
    const body = JSON.parse(answer.body) as Record<string, unknown>;
    if (actionId === "agents.import_preview" && body.schema === "AgentImportPreviewV1") { imports.set(surfaceSessionId, importWords(body)); return; }
    if (operation !== "prepare" || typeof actionId !== "string" || !Object.hasOwn(BROWSER_SETUP, actionId) || body.status !== "ready" || typeof body.planId !== "string" || typeof body.planDigest !== "string") return;
    const lines = planWords(database, body);
    if (lines.length === 0) return;
    const held = plans.get(surfaceSessionId) ?? new Map<string, Plan>();
    held.set(body.planId, { planDigest: body.planDigest, lines });
    // ponytail: the newest 20 plans for each tab; an older one has expired or been left.
    if (held.size > 20) held.delete(held.keys().next().value!);
    plans.set(surfaceSessionId, held);
  } catch { /* not a plan, nothing to name */ }
};

/** A session opened from a one time link. It gets the right only where the link proves the owner. */
export const linkRedeemed = (surfaceSessionId: string): void => { if (headlessConfirmable()) linked.set(surfaceSessionId, Date.now() + linkMs()); };
export const sessionEnded = (surfaceSessionId: string): void => { for (const held of [linked, plans, imports, refused, asks]) held.delete(surfaceSessionId); };

/** Pairing a phone from a tab, in Activity's words. Only the link proves it: where a window runs, the window pairs. Showing a code changes nothing, so it has no words. */
const PHONE_PAIRING: Readonly<Record<string, string | undefined>> = { on: "Turn the phone remote on", pair: undefined, confirm: "Pair a phone" };
const phonePairing = (raw: string): boolean => {
  try {
    const { actionId, operation, input } = JSON.parse(raw) as { actionId?: unknown; operation?: unknown; input?: { op?: unknown } };
    return actionId === "devices.phone" && operation === "commit" && Object.hasOwn(PHONE_PAIRING, String(input?.op));
  } catch { return false; }
};

/** How this tab's setup commit is proved, if it is. An Approve answers its one change once. */
export const browserProof = (surfaceSessionId: string, raw: string): "link" | "app" | undefined => {
  const linkHolds = (linked.get(surfaceSessionId) ?? 0) > Date.now() && headlessConfirmable();
  if (phonePairing(raw)) return linkHolds ? "link" : undefined;
  const setup = setupCommit(raw);
  if (setup === undefined) return undefined;
  if (linkHolds) return "link";
  const ask = asks.get(surfaceSessionId);
  if (ask?.state !== "approved" || ask.digest !== setup.digest || ask.at + askMs <= Date.now()) return undefined;
  asks.delete(surfaceSessionId);
  return "app";
};

/** Remembers the setup change the window guard just refused this tab, and tells the page which proof it can bring. */
export const refusedSetup = (surfaceSessionId: string, raw: string, answer: CommandResponse): CommandResponse => {
  const setup = answer.status === 403 && answer.body.includes("\"connect_window_required\"") ? setupCommit(raw, surfaceSessionId) : undefined;
  if (setup === undefined) return answer;
  refused.set(surfaceSessionId, setup);
  return { status: 403, body: JSON.stringify({ error: "connect_window_required", proof: connectEnvironment.headless() ? "link" : "ask" }) };
};

/** Writes a change a tab made to Activity, with how it was proved. A refused or rolled back change changed nothing, so it is not written. */
export const recordBrowserChange = (database: DatabaseSync, raw: string, proof: "link" | "app", answer: CommandResponse): void => {
  let status: unknown;
  try {
    const result = JSON.parse(answer.body) as { status?: unknown; schema?: string; setUp?: boolean; state?: string };
    if (result.schema === "BrowserSetupStatusV1" && (!result.setUp || result.state === "unavailable")) return;
    status = result.status;
  } catch { return; }
  if (answer.status >= 300 || status === "rejected" || status === "rolled_back") return;
  const { actionId, input } = JSON.parse(raw) as { actionId: string; input?: { op?: unknown } };
  const label = actionId === "devices.phone" ? PHONE_PAIRING[String(input?.op)] : BROWSER_SETUP[actionId] ?? actionId;
  if (label === undefined) return;
  database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('browser', 'browser_change', ?, 'person', ?, ?)")
    .run(JSON.stringify(label), proof === "link" ? "From the browser, by link" : "From the browser, approved in the app", new Date().toISOString());
  projectionChanged(database);
  console.log(`Browser change: ${actionId}, ${proof === "link" ? "from the browser, by link" : "from the browser, approved in the app"}`);
};

const json = (status: number, value: unknown): CommandResponse => ({ status, body: JSON.stringify(value) });
const live = (ask: Ask, now: number): boolean => ask.state === "waiting" && ask.at + askMs > now;
/** Every ask that waits for the window now, for the window's prompt and the notice that reaches a hidden window. */
export const waitingAsks = (now = Date.now()): readonly Ask[] => [...asks.values(), ...roomAsks.values(), ...program === undefined ? [] : [program]].filter((ask) => live(ask, now));

/** Enclavis asks the window for one decision on a room change, named by who asked. The answer comes once: approved, declined, or expired after the time every ask has. The return withdraws it. */
export const askForRoom = (who: string, lines: readonly string[], answer: (outcome: "approved" | "declined" | "expired") => void): (() => void) => {
  const askId = randomBytes(12).toString("base64url");
  const end = (outcome?: "approved" | "declined" | "expired"): void => { if (!roomAsks.delete(askId)) return; clearTimeout(timer); if (outcome !== undefined) answer(outcome); };
  const timer = setTimeout(() => end("expired"), askMs); timer.unref();
  roomAsks.set(askId, { actionId: "room", digest: "", lines, askId, asker: "room", who, at: Date.now(), state: "waiting", answer: end });
  return () => end();
};

/* Where a program's ask stands. A settled answer is read once, then the ask is gone. */
const programAnswer = (askId: unknown, now: number): CommandResponse => {
  const ask = program;
  if (ask === undefined || ask.askId !== askId) return json(404, { error: "not_found" });
  const asked = ask.outcome ?? (ask.state === "declined" ? "declined" : ask.at + askMs > now ? "waiting" : "expired");
  if (asked !== "waiting" && asked !== "running") program = undefined;
  return json(200, { schema: "BrowserAccessV1", asked, ...asked === "done" ? { result: ask.result } : {} });
};

/*
 * A program asks the window for its whole set up plan, or for one model delegation. Connect names the plan itself from what the program sent.
 * The ask waits while the window holds its seat or a paired phone can answer, so an owner away from the Mac answers on the phone.
 * With neither, a headless Connect leaves it to the owner's --confirm, and a desktop one asks for its window.
 */
const programAsk = async <P extends ProgramPlan, A>(setup: ProgramSetup<P, A> | undefined, asked: A, now: number, what: "Setup" | "Delegation" | "Change", who?: string, from?: string): Promise<CommandResponse> => {
  if (setup === undefined) return json(409, { error: "nothing_to_ask" });
  if (!windowOpen() && !phoneOn()) return json(409, { error: connectEnvironment.headless() ? "nothing_to_ask" : "app_closed" });
  if (naming || program !== undefined && (live(program, now) || program.outcome === "running")) return json(409, { error: "ask_open" });
  naming = true;
  try {
    const plan = await setup.name(asked);
    if (typeof plan === "string") return json(409, { error: plan });
    if ("refused" in plan) return json(409, { error: "ask_refused", message: plan.refused });
    program = { actionId: what.toLowerCase(), digest: plan.digest, lines: plan.lines, run: (by) => setup.run(plan, by), declined: (by) => setup.declined(plan, by), askId: randomBytes(12).toString("base64url"), asker: "program", ...who === undefined ? {} : { who }, ...from === undefined ? {} : { from }, at: Date.now(), state: "waiting" };
    console.log(`${what} ask: ${who ?? "a program on this computer"} asks for ${plan.lines.length} ${plan.lines.length === 1 ? "change" : "changes"}`);
    return json(200, { schema: "BrowserAccessV1", asked: "waiting", askId: program.askId, window: windowOpen(), ...phoneOn() ? { phone: true } : {} });
  } finally { naming = false; }
};

/*
 * A paired device asks the owner for one settings change. It never waits on a closed window: with no
 * seat and no phone that can answer, it is declined at once and nothing is written.
 */
export const deviceAsk = async <P extends ProgramPlan, A extends { readonly who: string }>(setup: ProgramSetup<P, A> | undefined, asked: A, deviceId: string): Promise<CommandResponse> => {
  if (!windowOpen() && !phoneOn()) return json(200, { state: "declined", reason: "no_local_seat" });
  const answer = await programAsk(setup, asked, Date.now(), "Change", asked.who, deviceId);
  return answer.status === 200 ? json(200, { state: "waiting", askId: (JSON.parse(answer.body) as { askId: string }).askId }) : answer;
};

/**
 * Where a paired device's change ask stands, for the device that asked it only. An approved answer stays readable
 * until the ask expires, so a device that lost the first read reads it again. Any other settled answer is read once.
 */
export const remoteChangeAnswer = (askId: unknown, deviceId: string, now = Date.now()): CommandResponse => {
  if (program?.actionId !== "change" || program.from !== deviceId) return json(404, { error: "not_found" });
  if (program.askId === askId && program.outcome === "done" && program.at + askMs > now) return json(200, { state: "approved", result: program.result });
  const read = programAnswer(askId, now);
  if (read.status !== 200) return read;
  const { asked, result } = JSON.parse(read.body) as { asked: string; result?: unknown };
  return json(200, asked === "waiting" || asked === "running" ? { state: "waiting" } : asked === "done" ? { state: "approved", result } : asked === "changed" ? { state: "declined", reason: "plan_changed" } : { state: asked });
};

/* On Approve Connect commits the plan it showed, by itself, while the program waits for the answer. */
const runApproved = (ask: ProgramAsk, by: string): void => {
  ask.outcome = "running";
  void ask.run(by).then((result) => result, (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })).then((result) => {
    ask.outcome = result === "changed" ? "changed" : "done";
    if (result === "changed") changedAsk = ask.askId;
    ask.result = result === "changed" ? undefined : result;
    // The program has five minutes from the end of the run to read the answer.
    ask.at = Date.now();
  });
};

/** The program's ask that waits now, as a phone shows it. */
export const programWaiting = (now = Date.now()): { readonly askId: string; readonly digest: string; readonly what: string; readonly lines: readonly string[]; readonly at: number } | undefined =>
  program !== undefined && live(program, now) ? { askId: program.askId, digest: program.digest, what: program.actionId, lines: program.lines, at: program.at } : undefined;

/** Settles a waiting ask once; the first answer wins, so the other side finds it gone. A program's Approve runs now; either answer is said in Activity with `by`. */
const settle = (ask: Ask, approve: boolean, by: string, now: number): void => {
  ask.state = approve ? "approved" : "declined";
  // The tab has five minutes from the Approve to send its change; a program's change runs now.
  ask.at = now;
  if (ask === program && ask.state === "approved") runApproved(program, by);
  if (ask === program && ask.state === "declined") program.declined(by);
  if (ask === program) console.log(`${program.actionId} ask: ${ask.state} ${by}`);
  roomAsks.get(ask.askId)?.answer(ask.state);
};

/** A phone's answer to the program's ask, after its passkey checked. Only the ask that waits now, with this plan, is answered. */
export const answerProgramAsk = (askId: string, digest: string, approve: boolean, by: string, now = Date.now()): boolean => {
  if (program === undefined || !live(program, now) || program.askId !== askId || program.digest !== digest) return false;
  settle(program, approve, by, now);
  return true;
};

/** The browser_access actions. A tab or a program reads its own ask and asks; only the window answers. */
export const handleBrowserAccess = async (path: string, raw: string, session: string | undefined, setup?: ProgramSetup, delegate?: ProgramSetup<ProgramPlan, DelegationAskV1>): Promise<CommandResponse> => {
  const { input, window } = JSON.parse(raw) as { input: { op?: string; askId?: string; useEnvKeys?: boolean; delegation?: DelegationAskV1 }; window?: boolean };
  const tab = session?.startsWith("browser:") === true ? session.slice("browser:".length) : undefined;
  const now = Date.now();
  if (path === "/governance/browser-access") {
    if (window === true) return json(200, { schema: "BrowserAccessV1", asks: waitingAsks(now).map((ask) => ({ askId: ask.askId, asker: ask.asker, ...ask.who === undefined ? {} : { who: ask.who }, lines: ask.lines, at: new Date(ask.at).toISOString(), expiresAt: new Date(ask.at + askMs).toISOString() })), ...changedAsk === undefined ? {} : { changed: changedAsk } });
    if (tab === undefined) return input.askId === undefined ? json(403, { error: "connect_window_required" }) : programAnswer(input.askId, now);
    const until = headlessConfirmable() ? linked.get(tab) ?? 0 : 0;
    const ask = asks.get(tab);
    return json(200, { schema: "BrowserAccessV1", proof: connectEnvironment.headless() ? "link" : "ask", app: windowOpen(), ...until > now ? { leftMs: until - now } : {}, ...ask === undefined ? {} : { askId: ask.askId, asked: ask.at + askMs > now ? ask.state : "expired" } });
  }
  if (input.op === "ask") {
    if (tab === undefined && window !== true) return input.delegation === undefined ? programAsk(setup, input.useEnvKeys === true, now, "Setup") : programAsk(delegate, input.delegation, now, "Delegation");
    const change = tab === undefined ? undefined : refused.get(tab);
    if (tab === undefined || change === undefined || change.lines.length === 0 || connectEnvironment.headless()) return json(409, { error: "nothing_to_ask" });
    refused.delete(tab);
    const askId = randomBytes(12).toString("base64url");
    asks.set(tab, { ...change, askId, asker: "tab", at: now, state: "waiting" });
    // ponytail: one ask per tab; a tab that floods asks only replaces its own.
    return json(200, { schema: "BrowserAccessV1", asked: "waiting", askId });
  }
  if (window !== true) return json(403, { error: "connect_window_required" });
  const ask = waitingAsks(now).find((item) => item.askId === input.askId);
  if (ask === undefined) return json(404, { error: "not_found" });
  settle(ask, input.op === "approve", "in the app", now);
  return json(200, { schema: "BrowserAccessV1", asks: [] });
};
