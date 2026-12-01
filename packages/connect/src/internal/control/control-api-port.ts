import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { bindLoopback, rememberedPort, rememberPort } from "../agents/model-endpoint-primitives.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { connectControlApiAddressFile } from "../lifecycle/data-directory.js";

/**
 * The control API on a loopback port, for scripts that cannot open a Unix socket.
 *
 * Off until the person turns it on in the Connect window. It listens on
 * 127.0.0.1 and nowhere else, so nothing beyond this Mac reaches it. Every
 * request carries the key as a bearer; the key lives only in the keychain, and
 * this process keeps only its digest. A request with an Origin header came from
 * a web page and is refused, so no page can spend the key, and no CORS header
 * is ever sent. Requests that pass go to the socket's own routes, so the port
 * has no second API and never holds the window's seat.
 */
export interface ControlApiStatusV1 { readonly schema: "ControlApiStatusV1"; readonly on: boolean; readonly port?: number }
export type ControlApiChangeV1 = { readonly op: "on" | "replace" | "off" };
type Route = (request: IncomingMessage, response: ServerResponse) => void;

/** The port tried first when Connect has never served the API and no variable names one. */
export const CONTROL_API_DEFAULT_PORT = 4791;
const keyLocator = credentialLocator("control-api", "control_api_key", 0);
const digest = (text: string): Buffer => createHash("sha256").update(text, "utf8").digest();

let store: CredentialStore | undefined;
let route: Route | undefined;
let keyDigest: Buffer | undefined;
let open: { readonly server: Server; readonly port: number } | undefined;

const refuse = (response: ServerResponse, status: number, error: string): void => {
  response.writeHead(status, { "content-type": "application/json", ...status === 401 ? { "www-authenticate": "Bearer" } : {} });
  response.end(JSON.stringify({ error }));
};

const gate = (port: number) => (request: IncomingMessage, response: ServerResponse): void => {
  if (request.headers.origin !== undefined) { refuse(response, 403, "origin_refused"); return; }
  // A name other than this address is a page that pointed its own host name here.
  if (request.headers.host !== `127.0.0.1:${port}` && request.headers.host !== `localhost:${port}`) { refuse(response, 403, "host_refused"); return; }
  const given = /^Bearer ([\x21-\x7e]{1,512})$/.exec(request.headers.authorization ?? "")?.[1];
  const held = keyDigest;
  if (given === undefined || held === undefined || !timingSafeEqual(digest(given), held)) { refuse(response, 401, "api_key_required"); return; }
  route?.(request, response);
};

const listen = async (): Promise<void> => {
  const server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true });
  server.headersTimeout = 3_000;
  server.requestTimeout = 5_000;
  server.maxHeadersCount = 32;
  server.maxConnections = 64;
  const record = rememberedPort(connectControlApiAddressFile());
  const wanted = record.kind === "port" ? record.port : connectEnvironment.apiPort() ?? CONTROL_API_DEFAULT_PORT;
  if (!await bindLoopback(server, wanted) && !await bindLoopback(server, 0)) throw new Error("Connect could not open a port for the API.");
  const address = server.address();
  const port = address !== null && typeof address === "object" ? address.port : 0;
  try { rememberPort(connectControlApiAddressFile(), port); }
  catch (error) { await new Promise<void>((resolve) => server.close(() => resolve())); throw error; }
  server.on("request", gate(port));
  open = { server, port };
};

const shut = async (): Promise<void> => {
  const held = open;
  open = undefined;
  if (held === undefined) return;
  await new Promise<void>((resolve) => { held.server.close(() => resolve()); held.server.closeAllConnections(); });
};

export const controlApiStatus = (): ControlApiStatusV1 => ({ schema: "ControlApiStatusV1", on: open !== undefined, ...open === undefined ? {} : { port: open.port } });

/** Called once by the socket server. A key kept from before means the person left the API on. */
export const startControlApi = async (credentials: CredentialStore, socketRoutes: Route): Promise<void> => {
  store = credentials;
  route = socketRoutes;
  try {
    const key = await credentials.read(keyLocator);
    if (key === undefined) return;
    keyDigest = digest(key);
    await listen();
  } catch (error) {
    keyDigest = undefined;
    console.error(JSON.stringify({ event: "control_api_not_started", message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
  }
};

export const stopControlApi = shut;

/**
 * Turns the API on, replaces its key or turns it off. On and replace answer
 * the new key, once; it is never read back. Off takes the key out of the keychain.
 */
export const changeControlApi = async (change: ControlApiChangeV1): Promise<{ readonly status: number; readonly body: string }> => {
  if (store === undefined || route === undefined) return { status: 503, body: JSON.stringify({ error: "control_api_unavailable" }) };
  if (change.op === "off") {
    await shut();
    keyDigest = undefined;
    await store.remove(keyLocator);
    return { status: 200, body: JSON.stringify(controlApiStatus()) };
  }
  if ((change.op === "on") === (open !== undefined)) return { status: 409, body: JSON.stringify({ error: open === undefined ? "control_api_off" : "control_api_on" }) };
  const key = `ecx_${randomBytes(32).toString("base64url")}`;
  await store.put(keyLocator, key);
  keyDigest = digest(key);
  if (open === undefined) {
    try { await listen(); } catch (error) { keyDigest = undefined; await store.remove(keyLocator); throw error; }
  }
  return { status: 200, body: JSON.stringify({ ...controlApiStatus(), key }) };
};
