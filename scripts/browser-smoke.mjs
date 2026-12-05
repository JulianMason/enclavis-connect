import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const sidecar = join(root, "artifacts/connectd-macos-arm64");
const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-browser-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const env = { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
const daemon = spawn(sidecar, [], { cwd: staging, env, stdio: ["ignore", "pipe", "pipe"] });

const unix = (path, method, body = "") => new Promise((resolve, reject) => {
  const request = execFileSync(process.execPath, ["--input-type=module", "-e", `import { request } from 'node:http'; const r=request({socketPath:${JSON.stringify(socket)},path:${JSON.stringify(path)},method:${JSON.stringify(method)}},s=>{let b='';s.setEncoding('utf8');s.on('data',c=>b+=c);s.on('end',()=>process.stdout.write(JSON.stringify({status:s.statusCode,body:b})));});r.on('error',()=>process.exit(1));r.end(${JSON.stringify(body)});`], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try { resolve(JSON.parse(request)); } catch (error) { reject(error); }
});
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const http = (url, options = {}) => new Promise((resolve, reject) => {
  const parsed = new URL(url);
  const request = httpRequest({ hostname: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`, method: options.method ?? "GET", headers: options.headers ?? {} }, (response) => { let value = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { value += chunk; }); response.on("end", () => resolve({ status: response.statusCode, body: value })); });
  request.on("error", reject);
  if (options.body) request.write(options.body);
  request.end();
});
const json = (response) => JSON.parse(response.body);
try {
  let control;
  for (let attempt = 0; attempt < 100; attempt++) { try { control = await unix("/v1/control/action", "POST", JSON.stringify({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} })); if (control.status === 200) break; } catch {} await wait(25); }
  if (!control || control.status !== 200) throw new Error("connectd Unix control status did not become ready");
  const status = json(control);
  const origin = status.browser.origin;
  const parsed = new URL(origin);
  if (parsed.hostname !== "127.0.0.1") throw new Error(`browser listener is not loopback-only: ${origin}`);
  const staticPage = await http(`${origin}/`, { headers: { Host: parsed.host } });
  if (staticPage.status !== 200 || staticPage.body !== readFileSync(join(root, "apps/web/dist/index.html"), "utf8")) throw new Error("browser did not serve the shared web index.html");
  for (const asset of ["app.js", "render.js", "styles.css", "refresh-controller.js"]) {
    const response = await http(`${origin}/${asset}`, { headers: { Host: parsed.host } });
    if (response.status !== 404) throw new Error(`legacy desktop asset remained reachable: ${asset}`);
  }
  const ticketResponse = await unix("/v1/control/browser-ticket", "POST");
  const ticket = json(ticketResponse);
  const ticketHeader = { Authorization: `Bearer ${ticket.ticket}`, Origin: origin, Host: parsed.host };
  const missing = await http(`${origin}/v1/ui/status`, { headers: { Host: parsed.host, Origin: origin } });
  if (missing.status !== 401) throw new Error(`missing capability was accepted: ${missing.status}`);
  const wrongHost = await http(`${origin}/v1/ui/status`, { headers: { Host: "localhost", Origin: origin } });
  if (wrongHost.status !== 400) throw new Error(`host confusion was accepted: ${wrongHost.status}`);
  const wrongOrigin = await http(`${origin}/v1/ui/session`, { method: "POST", headers: { ...ticketHeader, Origin: "http://localhost" } });
  if (wrongOrigin.status !== 403) throw new Error(`hostile Origin was accepted: ${wrongOrigin.status}`);
  const sessionResponse = await http(`${origin}/v1/ui/session`, { method: "POST", headers: ticketHeader });
  if (sessionResponse.status !== 200) throw new Error(`ticket exchange failed: ${sessionResponse.status}`);
  const session = json(sessionResponse).token;
  const replay = await http(`${origin}/v1/ui/session`, { method: "POST", headers: ticketHeader });
  if (replay.status !== 401) throw new Error(`replayed ticket was accepted: ${replay.status}`);
  // The page reads status as a control action on /v1/ui/action. The old status route stays closed.
  const statusAction = JSON.stringify({ schema: "connect.control.v1", actionId: "product.status", operation: "query", input: {} });
  const sessionHeader = { Authorization: `Bearer ${session}`, Origin: origin, Host: parsed.host, "Content-Type": "application/json" };
  const retired = await http(`${origin}/v1/ui/status`, { method: "POST", headers: sessionHeader });
  if (retired.status !== 410) throw new Error(`retired browser status route answered: ${retired.status}`);
  const getRejected = await http(`${origin}/v1/ui/action`, { headers: sessionHeader });
  if (getRejected.status === 200) throw new Error("browser action GET was not rejected");
  const authorized = await http(`${origin}/v1/ui/action`, { method: "POST", headers: sessionHeader, body: statusAction });
  if (authorized.status !== 200 || json(authorized).database.owner !== "connectd") throw new Error("authorized browser status did not reach connectd");
  const hostileSession = await http(`${origin}/v1/ui/action`, { method: "POST", headers: { ...sessionHeader, Origin: "http://localhost" }, body: statusAction });
  if (hostileSession.status !== 403) throw new Error(`session accepted hostile Origin: ${hostileSession.status}`);
  const report = { schema: "BrowserHostSmokeV1", status: "pass", origin, loopback_only: true, shared_index_sha256: createHash("sha256").update(staticPage.body).digest("hex"), checks: { missing_capability: "rejected", wrong_host: "rejected", wrong_origin: "rejected", expired_or_replayed_ticket: "rejected", retired_status_route: "gone", authorized_status: "connectd" } };
  console.log(JSON.stringify(report));
} finally {
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(500)]);
  rmSync(staging, { recursive: true, force: true });
}
