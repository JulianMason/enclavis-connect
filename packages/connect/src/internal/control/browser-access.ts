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
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isSea } from "node:sea";
import type { DatabaseSync } from "node:sqlite";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { importWords, planWords } from "./browser-ask-words.js";
import type { CommandResponse } from "./connection-commands.js";

/** The setup changes a proved tab may make, each in the words the window and Activity show. */
export const BROWSER_SETUP: Readonly<Record<string, string>> = {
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
const linkProves = (): boolean => connectEnvironment.headless() && !existsSync(join(dataDirectory(), "touch-id-on"));

type Setup = { readonly actionId: string; readonly digest: string; readonly lines: readonly string[] };
type Ask = Setup & { readonly askId: string; at: number; state: "waiting" | "approved" | "declined" };
type Plan = { readonly planDigest: string; readonly lines: readonly string[] };
const linked = new Map<string, number>();
/** What each session's prepared plans and import list will do, in the window's words, by plan id or item id. */
const plans = new Map<string, Map<string, Plan>>();
const imports = new Map<string, Map<string, string>>();
const refused = new Map<string, Setup>();
const asks = new Map<string, Ask>();
let windowOpen = (): boolean => false;
/** The control server says whether the window holds its seat, so a tab knows whether an ask can be answered now. */
export const watchWindow = (open: () => boolean): void => { windowOpen = open; };

/*
 * A setup commit, with what it will do. A commit names its plan by id and digest, and the window's words
 * come from the plan Connect sent back for that id with that same digest; an import names the items of
 * the list Connect read. A commit Connect cannot name gets no lines, and so cannot be asked.
 */
const setupCommit = (raw: string, session = ""): Setup | undefined => {
  try {
    const { actionId, operation, input } = JSON.parse(raw) as { actionId?: unknown; operation?: unknown; input?: { decision?: unknown; planId?: unknown; planDigest?: unknown; itemIds?: unknown } };
    if (operation !== "commit" || typeof actionId !== "string" || !Object.hasOwn(BROWSER_SETUP, actionId)) return undefined;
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
export const linkRedeemed = (surfaceSessionId: string): void => { if (linkProves()) linked.set(surfaceSessionId, Date.now() + linkMs()); };
export const sessionEnded = (surfaceSessionId: string): void => { for (const held of [linked, plans, imports, refused, asks]) held.delete(surfaceSessionId); };

/** How this tab's setup commit is proved, if it is. An Approve answers its one change once. */
export const browserProof = (surfaceSessionId: string, raw: string): "link" | "app" | undefined => {
  const setup = setupCommit(raw);
  if (setup === undefined) return undefined;
  if ((linked.get(surfaceSessionId) ?? 0) > Date.now() && linkProves()) return "link";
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
  try { status = (JSON.parse(answer.body) as { status?: unknown }).status; } catch { return; }
  if (answer.status >= 300 || status === "rejected" || status === "rolled_back") return;
  const actionId = String((JSON.parse(raw) as { actionId: string }).actionId);
  database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('browser', 'browser_change', ?, 'person', ?, ?)")
    .run(JSON.stringify(BROWSER_SETUP[actionId] ?? actionId), proof === "link" ? "From the browser, by link" : "From the browser, approved in the app", new Date().toISOString());
  projectionChanged(database);
  console.log(`Browser change: ${actionId}, ${proof === "link" ? "from the browser, by link" : "from the browser, approved in the app"}`);
};

const json = (status: number, value: unknown): CommandResponse => ({ status, body: JSON.stringify(value) });

/** The browser_access actions. A tab reads its own right and asks; only the window answers. */
export const handleBrowserAccess = (path: string, raw: string, session: string | undefined): CommandResponse => {
  const { input, window } = JSON.parse(raw) as { input: { op?: string; askId?: string }; window?: boolean };
  const tab = session?.startsWith("browser:") === true ? session.slice("browser:".length) : undefined;
  const now = Date.now();
  if (path === "/governance/browser-access") {
    if (window === true) return json(200, { schema: "BrowserAccessV1", asks: [...asks.values()].filter((ask) => ask.state === "waiting" && ask.at + askMs > now).map((ask) => ({ askId: ask.askId, lines: ask.lines, at: new Date(ask.at).toISOString(), expiresAt: new Date(ask.at + askMs).toISOString() })) });
    if (tab === undefined) return json(403, { error: "connect_window_required" });
    const until = linkProves() ? linked.get(tab) ?? 0 : 0;
    const ask = asks.get(tab);
    return json(200, { schema: "BrowserAccessV1", proof: connectEnvironment.headless() ? "link" : "ask", app: windowOpen(), ...until > now ? { leftMs: until - now } : {}, ...ask === undefined ? {} : { asked: ask.at + askMs > now ? ask.state : "declined" } });
  }
  if (input.op === "ask") {
    const setup = tab === undefined ? undefined : refused.get(tab);
    if (tab === undefined || setup === undefined || setup.lines.length === 0 || connectEnvironment.headless()) return json(409, { error: "nothing_to_ask" });
    refused.delete(tab);
    asks.set(tab, { ...setup, askId: randomBytes(12).toString("base64url"), at: now, state: "waiting" });
    // ponytail: one ask per tab; a tab that floods asks only replaces its own.
    return json(200, { schema: "BrowserAccessV1", asked: "waiting" });
  }
  if (window !== true) return json(403, { error: "connect_window_required" });
  const ask = [...asks.values()].find((item) => item.askId === input.askId && item.state === "waiting" && item.at + askMs > now);
  if (ask === undefined) return json(404, { error: "not_found" });
  ask.state = input.op === "approve" ? "approved" : "declined";
  // The tab has five minutes from the Approve to send its change.
  ask.at = now;
  return json(200, { schema: "BrowserAccessV1", asks: [] });
};
