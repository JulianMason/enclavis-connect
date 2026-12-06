// The local network dashboard proof, shared by the Linux and Windows smokes. It needs a running headless
// Connect and run(args), which runs the owner command line and answers { status, stdout, stderr } without
// throwing. between(lan) runs while the dashboard is on and paired. Throws at the first fault.
import { request as httpsRequest } from "node:https";
import { connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";

const fail = (text) => { throw new Error(text); };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const find = (value, name) => { if (value === null || typeof value !== "object") return undefined; if (name in value) return value[name]; for (const item of Object.values(value)) { const found = find(item, name); if (found !== undefined) return found; } return undefined; };

export const lanProof = async (run, { log = console.log, between } = {}) => {
  const must = async (args) => { const result = await run(args); if (result.status !== 0) fail(`${args.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout).slice(0, 600)}`); return result.stdout; };
  const plainOn = await run(["lan", "on"]);
  if (plainOn.status === 0 || !plainOn.stderr.includes("Connect window")) fail(`lan on without --confirm was not refused for the window: ${plainOn.stderr.slice(0, 300)}`);
  const lan = JSON.parse(await must(["lan", "on", "--confirm"]));
  const addresses = find(lan, "addresses") ?? [];
  // A link local address can belong to an adapter with no network, so a routable private one comes first.
  const lanOrigin = addresses.find((origin) => !origin.includes("//169.254.")) ?? addresses[0] ?? fail(`lan on gave no address: ${JSON.stringify(lan).slice(0, 300)}`);
  const lanHost = new URL(lanOrigin).host;
  if (!/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|\[f[cd])/i.test(lanHost)) fail(`the dashboard is not on a private address: ${lanHost}`);
  const fingerprint = find(lan, "fingerprint") ?? fail("lan on gave no certificate fingerprint");
  // TLS pinned to the fingerprint the window shows, as a person checks it by eye. No agent, so every request
  // makes a full handshake: a resumed session shows no certificate to check.
  const lanFetch = (path, { at = lanOrigin, method = "GET", host = new URL(at).host, headers = {}, body } = {}) => new Promise((done, reject) => {
    const url = new URL(path, at);
    const sent = httpsRequest({ host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port, path: url.pathname, method, rejectUnauthorized: false, agent: false, headers: { host, ...body === undefined ? {} : { "content-type": "application/json" }, ...headers } }, (response) => {
      const seen = response.socket.getPeerCertificate().fingerprint256;
      if (seen !== fingerprint) { reject(new Error(`the certificate ${seen} is not the one Connect showed`)); response.destroy(); return; }
      let text = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => done({ status: response.statusCode, headers: response.headers, text }));
    });
    sent.on("error", reject); sent.end(body);
  });
  const pairWith = (code) => lanFetch("/v1/lan/pair", { method: "POST", headers: { origin: lanOrigin }, body: JSON.stringify({ code }) });
  const lanCode = /"code"\s*:\s*"([0-9A-Z]{8})"/.exec(await must(["lan", "pair", "--confirm"]))?.[1] ?? fail("lan pair printed no code");
  const wrongCode = await pairWith(lanCode.replace(/^./, (letter) => letter === "2" ? "3" : "2"));
  if (wrongCode.status !== 401 || !wrongCode.text.includes("pairing_code_wrong")) fail(`a wrong pairing code was not refused: ${wrongCode.status} ${wrongCode.text}`);
  const tooSoon = await pairWith(lanCode);
  if (tooSoon.status !== 429) fail(`the right code was taken at once after a wrong one: ${tooSoon.status} ${tooSoon.text}`);
  const wrongHost = await lanFetch("/", { host: `connect.example:${new URL(lanOrigin).port}` });
  if (wrongHost.status !== 400 || !wrongHost.text.includes("invalid_host")) fail(`a wrong Host header was not refused: ${wrongHost.status} ${wrongHost.text.slice(0, 200)}`);
  await wait(2_500);
  const paired = await pairWith(lanCode);
  const cookie = String(paired.headers["set-cookie"] ?? "").split(";")[0];
  if (paired.status !== 200 || !cookie.startsWith("__Host-enclavis-device=")) fail(`the pairing code did not pair: ${paired.status} ${paired.text}`);
  const page = await lanFetch("/");
  if (page.status !== 200 || !page.text.includes("<script")) fail(`the dashboard page did not load: ${page.status}`);
  const lanSession = JSON.parse((await lanFetch("/v1/ui/session", { method: "POST", headers: { origin: lanOrigin, cookie }, body: "{}" })).text);
  const lanToken = lanSession.token ?? fail(`the paired device got no session: ${JSON.stringify(lanSession).slice(0, 300)}`);
  if (lanSession.lan !== true) fail("the paired device's session does not say it came in through the local network");
  const lanAct = (envelope, headers = { cookie }) => lanFetch("/v1/ui/action", { method: "POST", headers: { origin: lanOrigin, authorization: `Bearer ${lanToken}`, ...headers }, body: JSON.stringify({ schema: "connect.control.v1", ...envelope }) });
  const lanAsk = (headers) => lanAct({ actionId: "product.status", operation: "query", input: {} }, headers);
  const lanStatus = await lanAsk({ cookie });
  if (lanStatus.status !== 200) fail(`the paired device could not read status: ${lanStatus.status} ${lanStatus.text.slice(0, 300)}`);
  const noCookie = await lanAsk({});
  if (noCookie.status !== 401) fail(`a session without its device cookie was let in: ${noCookie.status}`);
  const replayed = await pairWith(lanCode);
  if (replayed.status === 200) fail("a used pairing code paired a second time");
  // The device may look and take power away. Anything else, stopping Connect and reading a token included, is for this machine only.
  for (const [what, envelope] of [
    ["stop Connect", { actionId: "product.lifecycle", operation: "commit", input: { action: "stop" } }],
    ["uninstall Connect", { actionId: "product.lifecycle", operation: "commit", input: { action: "uninstall" } }],
    ["read a harness token", { actionId: "tokens.read", operation: "query", input: { agentId: "codex" } }],
    ["show a pairing code", { actionId: "product.lan", operation: "commit", input: { op: "pair" } }],
  ]) {
    const refused = await lanAct(envelope);
    if (refused.status !== 403 || !refused.text.includes("connect_local_only")) fail(`a paired device could ${what}: ${refused.status} ${refused.text.slice(0, 300)}`);
  }
  const lanPaused = await lanAct({ actionId: "product.pause", operation: "query", input: {} });
  if (lanPaused.status !== 200) fail(`the paired device could not read the pause switch: ${lanPaused.status} ${lanPaused.text.slice(0, 300)}`);
  if (find(JSON.parse(await must(["lan"])), "on") !== true) fail("the dashboard went off after the refused actions");
  log("a paired device was refused stop, uninstall, a token read and a pairing code with connect_local_only, and could still read status");
  const [lanAddress, lanPort] = [new URL(lanOrigin).hostname.replace(/^\[|\]$/g, ""), Number(new URL(lanOrigin).port)];
  // A socket that sends nothing, or sends its headers a line a second, is closed by the time limits.
  const heldFor = (trickle) => new Promise((done) => {
    const started = Date.now();
    let drip;
    const socket = tlsConnect({ host: lanAddress, port: lanPort, rejectUnauthorized: false }, () => { if (trickle) { socket.write("GET / HTTP/1.1\r\n"); drip = setInterval(() => socket.write("x-slow: 1\r\n"), 1_000); } });
    const cap = setTimeout(() => { clearInterval(drip); socket.destroy(); done(Infinity); }, 30_000);
    socket.on("data", () => undefined);
    socket.on("error", () => undefined);
    socket.once("close", () => { clearInterval(drip); clearTimeout(cap); done(Date.now() - started); });
  });
  const [silent, slow] = await Promise.all([heldFor(false), heldFor(true)]);
  if (!(silent < 15_000) || !(slow < 15_000)) fail(`a socket stayed open: silent ${silent} ms, slow headers ${slow} ms`);
  log(`a silent socket closed after ${silent} ms and a slow header socket after ${slow} ms`);
  await between?.({ lanFetch, lanOrigin, lanPort });
  await must(["lan", "off"]);
  const closed = await new Promise((done) => { const probe = tcpConnect({ host: lanAddress, port: lanPort }); probe.once("connect", () => { probe.destroy(); done(false); }); probe.once("error", (error) => done(error.code === "ECONNREFUSED")); });
  if (!closed) fail(`port ${lanPort} on ${lanAddress} still answers after lan off`);
  return `paired over TLS at ${lanHost} with the shown fingerprint and loaded the page; a wrong Host, a wrong code, a reused code and a session without its cookie were refused; off closed the port`;
};
