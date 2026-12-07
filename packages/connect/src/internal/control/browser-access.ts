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

type Setup = { readonly actionId: string; readonly digest: string };
type Ask = Setup & { readonly askId: string; at: number; state: "waiting" | "approved" | "declined" };
const linked = new Map<string, number>();
const refused = new Map<string, Setup>();
const asks = new Map<string, Ask>();
let windowOpen = (): boolean => false;
/** The control server says whether the window holds its seat, so a tab knows whether an ask can be answered now. */
export const watchWindow = (open: () => boolean): void => { windowOpen = open; };

const setupCommit = (raw: string): Setup | undefined => {
  try {
    const { actionId, operation, input } = JSON.parse(raw) as { actionId?: unknown; operation?: unknown; input?: { decision?: unknown } };
    if (operation !== "commit" || typeof actionId !== "string" || !Object.hasOwn(BROWSER_SETUP, actionId)) return undefined;
    if (actionId !== "agents.import" && input?.decision !== "approve") return undefined;
    return { actionId, digest: createHash("sha256").update(raw).digest("hex") };
  } catch { return undefined; }
};

/** A session opened from a one time link. It gets the right only where the link proves the owner. */
export const linkRedeemed = (surfaceSessionId: string): void => { if (linkProves()) linked.set(surfaceSessionId, Date.now() + linkMs()); };
export const sessionEnded = (surfaceSessionId: string): void => { linked.delete(surfaceSessionId); refused.delete(surfaceSessionId); asks.delete(surfaceSessionId); };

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
  const setup = answer.status === 403 && answer.body.includes("\"connect_window_required\"") ? setupCommit(raw) : undefined;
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
    if (window === true) return json(200, { schema: "BrowserAccessV1", asks: [...asks.values()].filter((ask) => ask.state === "waiting" && ask.at + askMs > now).map((ask) => ({ askId: ask.askId, label: BROWSER_SETUP[ask.actionId], at: new Date(ask.at).toISOString() })) });
    if (tab === undefined) return json(403, { error: "connect_window_required" });
    const until = linkProves() ? linked.get(tab) ?? 0 : 0;
    const ask = asks.get(tab);
    return json(200, { schema: "BrowserAccessV1", proof: connectEnvironment.headless() ? "link" : "ask", app: windowOpen(), ...until > now ? { leftMs: until - now } : {}, ...ask === undefined ? {} : { asked: ask.at + askMs > now ? ask.state : "declined" } });
  }
  if (input.op === "ask") {
    const setup = tab === undefined ? undefined : refused.get(tab);
    if (tab === undefined || setup === undefined || connectEnvironment.headless()) return json(409, { error: "nothing_to_ask" });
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
