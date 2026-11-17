import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolRunV1 } from "../../contracts/built-tool-types.js";
import { dataChanges, queryToolData } from "../persistence/built-tool-data.js";
import { listBuiltTools } from "../persistence/built-tool-store.js";

/*
 * A built tool's own screen: the ui/ files of its live version, served on a
 * loopback port of its own, so each tool is its own origin, apart from
 * Connect's window and from every other tool. The link carries a session in
 * its path, since a page framed by the Connect window gets no cookies. The
 * page may call its own tool, read its own data and hear when that data
 * changes, and nothing else: connect-src 'self' keeps it off the internet,
 * Connect's own origin and every other port, and the control socket is a Unix
 * socket no page can reach.
 */
export const screenParents = new Set(["tauri://localhost", "http://tauri.localhost"]);
const IDLE_MS = 10 * 60_000;
const MAX_BODY = 1024 * 1024;
type Run = (input: unknown) => Promise<BuiltToolRunV1 | string>;
type Screen = { readonly server: Server; readonly origin: string; readonly sessions: Map<string, number>; readonly clients: Map<ServerResponse, string>; run: Run };
const screens = new Map<string, Promise<Screen>>();
const TYPES: Readonly<Record<string, string>> = { html: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css", json: "application/json", svg: "image/svg+xml", txt: "text/plain", md: "text/markdown" };

const policy = (): string => `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors ${[...screenParents].join(" ")}; base-uri 'none'; form-action 'self'`;
const send = (response: ServerResponse, status: number, body: string, type = "application/json"): void => {
  response.writeHead(status, { "content-type": `${type}; charset=utf-8`, "content-length": Buffer.byteLength(body), "content-security-policy": policy(), "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store", "cross-origin-resource-policy": "same-origin" });
  response.end(body);
};
const refuse = (response: ServerResponse, status: number, message: string): void => send(response, status, JSON.stringify({ error: "screen_refused", message }));
const read = (request: IncomingMessage): Promise<unknown> => new Promise((resolve, reject) => {
  let text = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => { text += chunk; if (text.length > MAX_BODY) { request.destroy(); reject(new Error("too large")); } });
  request.on("end", () => { try { resolve(text === "" ? {} : JSON.parse(text) as unknown); } catch { reject(new Error("not JSON")); } });
  request.on("error", reject);
});
const filesOf = (database: DatabaseSync, name: string): Readonly<Record<string, string>> | undefined =>
  listBuiltTools(database).find((tool) => tool.name === name && tool.status === "live")?.files;

/* What the page loads as /_connect/screen.js: its own tool and data, by paths relative to its session. */
const SCREEN_JS = `(() => {
  const root = "/" + location.pathname.split("/")[1] + "/_connect/";
  const post = async (path, body) => {
    const response = await fetch(root + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.message || "Connect refused this.");
    return answer;
  };
  window.connect = {
    call: async (input = {}) => {
      const ran = await post("call", { input });
      if (ran.status !== "completed") throw new Error(ran.message || "The run did not finish.");
      if (ran.result === undefined) return undefined;
      try { return JSON.parse(ran.result); } catch { return ran.result; }
    },
    query: async (sql, ...params) => (await post("query", { sql, params })).rows,
    kv: async (key) => (await post("kv", { key })).value,
    live: (onChange) => { const source = new EventSource(root + "live"); source.addEventListener("changed", () => onChange()); return () => source.close(); },
  };
})();
`;

const serve = async (screen: Screen, database: DatabaseSync, name: string, request: IncomingMessage, response: ServerResponse): Promise<void> => {
  if (request.headers.host !== new URL(screen.origin).host) { refuse(response, 400, "This screen answers only on its own address."); return; }
  const url = new URL(request.url ?? "/", screen.origin);
  const [, session = "", ...rest] = url.pathname.split("/");
  const until = screen.sessions.get(session);
  if (until === undefined || until <= Date.now()) { screen.sessions.delete(session); refuse(response, 401, "This link has ended. Open the screen again from Connect."); return; }
  screen.sessions.set(session, Date.now() + IDLE_MS);
  const path = rest.join("/");
  if (path.split("/").some((part) => part === ".." || part === ".") || path.includes("\\") || path.includes("\0")) { refuse(response, 400, "This is not a file of the screen."); return; }
  if (request.method === "GET" && path === "_connect/screen.js") { send(response, 200, SCREEN_JS, "text/javascript"); return; }
  if (request.method === "GET" && path === "_connect/live") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    response.write(": open\n\n");
    screen.clients.set(response, session);
    request.on("close", () => screen.clients.delete(response));
    return;
  }
  if (request.method === "GET" && !path.startsWith("_connect/")) {
    const files = filesOf(database, name);
    const file = `ui/${path === "" || path.endsWith("/") ? `${path}index.html` : path}`;
    const text = files?.[file];
    if (text === undefined) { refuse(response, 404, files?.["ui/index.html"] === undefined ? "This tool has no screen in its live version." : "This screen has no such file."); return; }
    send(response, 200, text, TYPES[file.split(".").pop() ?? ""] ?? "text/plain");
    return;
  }
  if (request.method !== "POST" || request.headers.origin !== screen.origin) { refuse(response, 403, "Only this screen may call its tool."); return; }
  let asked: Record<string, unknown>;
  try { const value = await read(request); asked = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}; } catch { refuse(response, 400, "Send JSON of at most 1 MiB."); return; }
  try {
    if (path === "_connect/call") { const ran = await screen.run(asked.input ?? {}); if (typeof ran === "string") refuse(response, 409, ran); else send(response, 200, JSON.stringify(ran)); return; }
    if (path === "_connect/query") { send(response, 200, JSON.stringify(queryToolData(name, asked.sql, asked.params))); return; }
    if (path === "_connect/kv") {
      if (typeof asked.key !== "string") { refuse(response, 400, "kv needs a key."); return; }
      const row = queryToolData(name, "SELECT value FROM connect_kv WHERE key = ?", [asked.key]).rows[0] as { value: string } | undefined;
      send(response, 200, JSON.stringify(row === undefined ? {} : { value: JSON.parse(row.value) as unknown }));
      return;
    }
  } catch (error) { refuse(response, 409, error instanceof Error && error.name === "ConnectRefusal" ? error.message : "Connect could not answer this."); return; }
  refuse(response, 404, "A screen may call, query, kv and live.");
};

const start = async (database: DatabaseSync, name: string, run: Run): Promise<Screen> => {
  let screen: Screen | undefined;
  const server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (request, response) => {
    if (screen === undefined) { refuse(response, 503, "This screen is starting."); return; }
    serve(screen, database, name, request, response).catch(() => { if (!response.headersSent) refuse(response, 500, "Connect could not answer this."); });
  });
  server.headersTimeout = 5_000;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port: 0 }, resolve); });
  server.unref();
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the screen did not get a loopback port");
  screen = { server, origin: `http://127.0.0.1:${address.port}`, sessions: new Map(), clients: new Map(), run };
  const opened = screen;
  const changed = (changedName: string): void => { if (changedName === name) for (const client of opened.clients.keys()) client.write("event: changed\ndata: {}\n\n"); };
  dataChanges.on("changed", changed);
  /* An open page keeps its session; with no session and no page left, the port closes. */
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [client, session] of opened.clients) { opened.sessions.set(session, now + IDLE_MS); client.write(": still\n\n"); }
    for (const [session, until] of opened.sessions) if (until <= now) opened.sessions.delete(session);
    if (opened.sessions.size > 0) return;
    clearInterval(sweep);
    dataChanges.off("changed", changed);
    screens.delete(name);
    server.close();
    server.closeAllConnections();
  }, 30_000);
  sweep.unref();
  return screen;
};

/** A new link to one tool's screen, or why it has none. */
export const openScreen = async (database: DatabaseSync, name: string, run: Run): Promise<string | { readonly refused: string }> => {
  const files = filesOf(database, name);
  if (files === undefined) return { refused: "Only a live tool shows its screen. Make a version live first." };
  if (files["ui/index.html"] === undefined) return { refused: "This tool has no screen. A harness adds one as ui/index.html." };
  const pending = screens.get(name) ?? start(database, name, run);
  screens.set(name, pending);
  const screen = await pending.catch((error: unknown) => { screens.delete(name); throw error; });
  screen.run = run;
  const session = randomBytes(24).toString("base64url");
  screen.sessions.set(session, Date.now() + IDLE_MS);
  return `${screen.origin}/${session}/`;
};
