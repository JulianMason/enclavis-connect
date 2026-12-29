// A loopback stand in for Enclavis, and for the Gmail and Microsoft Graph APIs. It is not Enclavis.
// account: the native sign in Connect starts, with a fake account. Each grant is base64url claims, a dot, then random.
//   consent: the team cloud's POST /internal/connect/native-consent consents for its member and answers the redirect.
// socket: the remote channel at /v1/connect/remote-authority. It answers the handshake with catalogue serve and webhook
//   delivery, makes public addresses at /hooks/<routeId>, and sends Enclavis chat's asks with serve().
// hooks: a POST to a public address goes to Connect as webhook.deliver, and answers with Connect's webhook.result.
//   A POST with a validationToken query answers the token as text, as the backend spec asks for Microsoft.
// gmail and graph: the provider calls Connect makes with the owner's connection key. Each call is kept in calls.
// projects: given, the socket also offers room wake and lists these Projects, so the Account page shows them.
// refuse: given, a handshake that asks for any of these capabilities gets protocol.error and a 1002 close, as the
//   production box does for one it does not support. Each handshake's capabilities are kept in handshakes.
// failReads: while above 0, each catalogue.search takes one off and gets protocol.error request_failed and a 1002
//   close in place of its answer, as the production box did on 2026-12-29.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fail, repo } from "./scratch.mjs";

const { WebSocketServer } = createRequire(join(repo, "packages/connect/package.json"))("ws");
const protocolVersion = "enclavis.remote-authority.v1";
const capabilities = ["connections.v1", "catalogue.v1", "invocations.v1", "continuations.v1", "artifacts.v1", "registration-replay.v1", "stream-replay.v1", "effect-reconciliation.v1", "catalogue-serve.v1", "webhook-delivery.v1"];
const account = { account_id: "acct_ual_owner", security_generation: 1 };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (response, status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); return true; };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
// Connect's canonical JSON: keys sorted, no spaces.
export const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value);

export const startEnclavis = ({ projects, refuse = [] } = {}) => new Promise((resolve) => {
  const state = { sockets: [], kinds: [], handshakes: [], failReads: 0, consents: [], exchanges: [], routes: new Map(), gmail: { calls: [], historyId: 5000, added: [] }, graph: { calls: [], subscriptions: new Map() } };
  const authorizations = new Map();
  // Each code names the attempt it was issued for; the exchange spends it.
  const codes = new Map();
  const back = (id, asked) => { const code = `code_${randomBytes(8).toString("hex")}`; codes.set(code, id); return `${asked.redirect_uri}?code=${code}&state=${encodeURIComponent(asked.state)}`; };
  const waiting = new Map();
  const pending = (deliveryId, authorizationId) => ({ schema_version: "pending-session-delivery.v1", status: "pending_ack", delivery_id: deliveryId, pending_value: randomBytes(24).toString("base64url"), credential_channel: "macos_companion_refresh", native_authorization_id: authorizationId });

  const account_ = (request, url, sent, response) => {
    if (url.pathname === "/v1/auth/native/authorizations") {
      const id = `auth_${randomBytes(8).toString("hex")}`;
      authorizations.set(id, sent);
      return json(response, 200, { schema_version: "native-authorization-preparation.v1", authorization_id: id, expires_at: new Date(Date.now() + 600_000).toISOString(), browser_authorization_url: `${state.origin}/connect/authorize?authorization_id=${id}&state=${encodeURIComponent(sent.state)}` });
    }
    if (url.pathname === "/connect/authorize") {
      const id = url.searchParams.get("authorization_id");
      const asked = authorizations.get(id);
      response.writeHead(302, { location: back(id, asked) });
      return response.end() && true;
    }
    // The team cloud's consent for its signed in member, as the backend spec asks: the member's own Connect started this attempt.
    if (url.pathname === "/internal/connect/native-consent" && request.method === "POST") {
      const asked = authorizations.get(sent.authorization_id);
      if (asked === undefined) return json(response, 404, { error: "authorization_not_found" });
      if (sent.state !== asked.state || typeof sent.member_id !== "string" || !sent.member_id || typeof sent.name !== "string" || !sent.name || typeof sent.assurance !== "string" || !sent.assurance) return json(response, 400, { error: "consent_refused" });
      state.consents.push({ member_id: sent.member_id, name: sent.name, assurance: sent.assurance, authorization_id: sent.authorization_id });
      return json(response, 200, { redirect_url: back(sent.authorization_id, asked) });
    }
    const native = /^\/v1\/auth\/native\/authorizations\/([^/]+)\/(code-ack|exchange)$/.exec(url.pathname);
    if (native) {
      // Only the code issued for this attempt, with the verifier, redirect and state Connect began it with, is exchanged.
      const id = decodeURIComponent(native[1]); const asked = authorizations.get(id);
      if (asked === undefined || codes.get(sent.authorization_code) !== id) return json(response, 400, { error: "invalid_grant" });
      if (native[2] === "code-ack") return json(response, 200, { acknowledged: true });
      const verified = createHash("sha256").update(String(sent.code_verifier)).digest("base64url") === asked.code_challenge && sent.redirect_uri === asked.redirect_uri && sent.state === asked.state;
      codes.delete(sent.authorization_code);
      if (!verified) return json(response, 400, { error: "invalid_grant" });
      state.exchanges.push(id);
      return json(response, 200, pending(`dlv_${randomBytes(8).toString("hex")}`, id));
    }
    if (url.pathname === "/v1/auth/refresh") return json(response, 200, pending(`dlv_${randomBytes(8).toString("hex")}`, null));
    const ack = /^\/v1\/auth\/session-deliveries\/([^/]+)\/ack$/.exec(url.pathname);
    if (ack) return json(response, 200, { schema_version: "acknowledged-session-delivery.v1", status: "acknowledged", delivery_id: decodeURIComponent(ack[1]), credential_channel: "macos_companion_refresh", access_token: `${Buffer.from(JSON.stringify(account)).toString("base64url")}.${randomBytes(24).toString("base64url")}`, expires_in: 3600 });
    if (url.pathname === "/v1/auth/me") return json(response, 200, { display_name: "Ada Owner" });
    if (url.pathname === "/v1/auth/logout") return json(response, 200, {});
    return undefined;
  };

  const gmail_ = (request, url, sent, response) => {
    if (!url.pathname.startsWith("/gmail/v1/users/me/")) return undefined;
    const what = url.pathname.slice("/gmail/v1/users/me/".length);
    state.gmail.calls.push({ what, method: request.method, bearer: request.headers.authorization, ...(what === "history" ? { startHistoryId: url.searchParams.get("startHistoryId") } : {}), ...(what === "watch" ? { topicName: sent.topicName } : {}) });
    if (what === "watch") return json(response, 200, { historyId: String(state.gmail.historyId), expiration: String(state.gmail.expiration ?? Date.now() + 7 * 86_400_000) });
    if (what === "stop") return json(response, 200, {});
    if (what === "profile") return json(response, 200, { emailAddress: "owner@example.com", historyId: String(state.gmail.historyId) });
    if (what === "history") {
      const from = Number(url.searchParams.get("startHistoryId"));
      return json(response, 200, { history: state.gmail.added.filter((each) => each.historyId > from).map((each) => ({ id: String(each.historyId), messagesAdded: [{ message: { id: each.id, threadId: `t-${each.id}` } }] })), historyId: String(state.gmail.historyId) });
    }
    return json(response, 404, { error: { message: "not found" } });
  };

  const graph_ = async (request, url, sent, response) => {
    if (!url.pathname.startsWith("/v1.0/subscriptions")) return undefined;
    const id = url.pathname.split("/")[3];
    state.graph.calls.push({ method: request.method, id, bearer: request.headers.authorization, ...(request.method === "POST" ? { body: sent } : {}) });
    if (request.method === "POST") {
      // Graph checks the address first: it must answer the validation token as text within ten seconds.
      const token = `Validation: ${randomBytes(6).toString("hex")}`;
      const checked = await fetch(`${sent.notificationUrl}?validationToken=${encodeURIComponent(token)}`, { method: "POST" }).then(async (answer) => answer.status === 200 && (answer.headers.get("content-type") ?? "").startsWith("text/plain") && await answer.text() === token, () => false);
      if (!checked) return json(response, 400, { error: { code: "ValidationError", message: "Subscription validation request failed." } });
      const made = { id: randomUUID(), resource: sent.resource, changeType: sent.changeType, notificationUrl: sent.notificationUrl, clientState: sent.clientState, expirationDateTime: state.graph.expiration ?? sent.expirationDateTime };
      state.graph.subscriptions.set(made.id, made);
      return json(response, 201, made);
    }
    if (request.method === "DELETE") { state.graph.subscriptions.delete(id); response.writeHead(204); return response.end() && true; }
    if (id === undefined) return json(response, 200, { value: [...state.graph.subscriptions.values()] });
    const held = state.graph.subscriptions.get(id);
    return held === undefined ? json(response, 404, { error: { code: "ResourceNotFound" } }) : json(response, 200, held);
  };

  /** Hands one call to Connect as Enclavis does, and answers with Connect's webhook.result. */
  state.deliver = (routeId, headers, body) => {
    const socket = state.ready();
    const raw = Buffer.from(body);
    const deliveryId = `dlv_${randomUUID()}`;
    const answer = new Promise((done) => waiting.set(deliveryId, done));
    socket.send(JSON.stringify({ schema: "RemoteAuthorityServerEnvelopeV1", protocolVersion, socketGeneration: socket.generation, kind: "webhook.deliver", payload: { schema: "WebhookDeliveryV1", deliveryId, routeId, method: "POST", headers, bodyBase64: raw.toString("base64"), bodySha256: sha256(raw), receivedAt: new Date().toISOString() } }));
    return Promise.race([answer, pause(20_000).then(() => ({ status: "no answer from Connect in 20 seconds" }))]);
  };

  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", async () => {
      const url = new URL(request.url, state.origin);
      let sent = {};
      try { sent = raw ? JSON.parse(raw) : {}; } catch { sent = {}; }
      const hook = /^\/hooks\/([^/]+)$/.exec(url.pathname);
      if (hook && url.searchParams.has("validationToken")) { response.writeHead(200, { "content-type": "text/plain" }); return response.end(url.searchParams.get("validationToken")); }
      if (hook && request.method === "POST") {
        const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !["host", "connection", "content-length"].includes(name)));
        try { return json(response, 200, await state.deliver(hook[1], headers, raw)); } catch (error) { return json(response, 503, { error: error.message }); }
      }
      if (account_(request, url, sent, response) !== undefined || gmail_(request, url, sent, response) !== undefined || await graph_(request, url, sent, response) !== undefined) return;
      return json(response, 404, { error: { message: "not found" } });
    });
  });

  const sockets = new WebSocketServer({ server, path: "/v1/connect/remote-authority" });
  sockets.on("connection", (ws, request) => {
    const socket = { ws, bearer: /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1], generation: 1, readyAt: Infinity, asks: new Map() };
    state.sockets.push(socket);
    socket.send = (text) => ws.send(text);
    const reply = (requestId, kind, payload) => ws.send(JSON.stringify({ schema: "RemoteAuthorityServerEnvelopeV1", protocolVersion, socketGeneration: socket.generation, requestId, kind, payload }));
    ws.on("message", (data) => {
      const frame = JSON.parse(String(data));
      state.kinds.push(frame.kind);
      const { requestId, kind, payload } = frame;
      if (kind === "response") { socket.asks.get(requestId)?.(payload); socket.asks.delete(requestId); return; }
      const refusal = (code, message) => { ws.send(JSON.stringify({ schema: "RemoteAuthorityServerEnvelopeV1", protocolVersion, socketGeneration: socket.generation, requestId, kind: "protocol.error", payload: { schema: "RemoteAuthorityErrorV1", status: "error", code, message } })); ws.close(1002, code); };
      if (kind === "handshake") {
        state.handshakes.push(payload.capabilities);
        if (refuse.some((each) => payload.capabilities.includes(each))) return refusal("unsupported_capabilities", "requested capabilities are unsupported");
        socket.generation = frame.socketGeneration;
        socket.readyAt = Date.now() + 1_000;
        return reply(requestId, "response", { schema: "RemoteAuthorityHandshakeResultV1", protocolVersion, principal: account.account_id, accountSessionGeneration: account.security_generation, capabilities: projects ? [...capabilities, "room-wake.v1", "room-wake.project.v1"] : capabilities, maximumInflight: 16, heartbeatMs: 15_000, maximumFrameBytes: 1_048_576 });
      }
      if (kind === "projects.list" && projects) return reply(requestId, "response", { schema: "RoomWakeProjectsV1", projects });
      // Connect's own reads of the hosted side: an account with no hosted connections yet.
      if (kind === "connections.snapshot") return reply(requestId, "response", { schema: "ConnectionSnapshotV1", authorityId: "enclavis", status: "empty", generation: 0, models: [], toolSources: [] });
      if (kind === "catalogue.search" && state.failReads > 0) { state.failReads -= 1; return refusal("request_failed", "request failed"); }
      if (kind === "catalogue.search") return reply(requestId, "response", { schema: "SearchPageV1", status: "empty", total: 0, authorityRevision: 0, nextCursor: null, items: [] });
      if (kind === "ping") return reply(requestId, "pong", { schema: "RemoteAuthorityPongV1", sentAt: payload.sentAt });
      if (kind === "registration.declare") return reply(requestId, "response", { schema: "RemoteAuthorityRegistrationResultV1", attachmentId: payload.attachmentId, referenceCount: 1 });
      if (kind === "webhook.route") {
        if (payload.action === "remove") { state.routes.delete(payload.routeId); return reply(requestId, "response", { schema: "WebhookRouteResultV1", requestId: payload.requestId, status: "removed" }); }
        const routeId = `rt_${randomBytes(8).toString("hex")}`;
        state.routes.set(routeId, { provider: payload.provider, label: payload.label });
        return reply(requestId, "response", { schema: "WebhookRouteResultV1", requestId: payload.requestId, status: "created", routeId, publicUrl: `${state.origin}/hooks/${routeId}` });
      }
      if (kind === "webhook.result") { waiting.get(payload.deliveryId)?.(payload); waiting.delete(payload.deliveryId); return reply(requestId, "response", { schema: "WebhookDeliveryResultAckV1", deliveryId: payload.deliveryId, settled: true }); }
      if (requestId !== undefined) reply(requestId, "response", {});
    });
    ws.on("close", () => { socket.closed = true; });
  });

  /** The newest open socket whose handshake is a second old, so Connect has made it ready. */
  state.ready = () => {
    const socket = state.sockets.filter((each) => !each.closed && Date.now() >= each.readyAt).at(-1);
    if (socket === undefined) fail("No ready socket from Connect to the stand in Enclavis.");
    return socket;
  };
  /** Waits until Connect holds a ready socket. */
  state.waitReady = async (ms = 30_000) => {
    for (const ends = Date.now() + ms; Date.now() < ends; await pause(250)) if (state.sockets.some((each) => !each.closed && Date.now() >= each.readyAt)) return true;
    return false;
  };
  /** Sends one of Enclavis chat's asks over the socket, and gives Connect's answer. */
  state.serve = (kind, payload, ms = 130_000) => {
    const socket = state.ready();
    const requestId = `ask_${randomUUID()}`;
    const answer = new Promise((done) => socket.asks.set(requestId, done));
    socket.send(JSON.stringify({ schema: "RemoteAuthorityServerEnvelopeV1", protocolVersion, socketGeneration: socket.generation, requestId, kind, payload }));
    return Promise.race([answer, pause(ms).then(() => ({ status: `no answer from Connect in ${ms / 1000} seconds` }))]);
  };
  /** A press as the backend mints it for one call: keyed by the socket's bearer, never by anything a model holds. */
  state.press = (clientRequestId, address, input, { expiresAt = new Date(Date.now() + 60_000).toISOString(), bearer = state.ready().bearer } = {}) => {
    const key = createHmac("sha256", bearer).update("enclavis-connect-press.v1").digest();
    const digest = sha256(canonical({ address, input }));
    return { expiresAt, digest, mac: createHmac("sha256", key).update(`enclavis-connect-press.v1\n${clientRequestId}\n${expiresAt}\n${digest}`).digest("hex") };
  };
  /** Adds one new inbox message to the Gmail stand in's history. */
  state.gmail.mail = (id) => { state.gmail.historyId += 1; state.gmail.added.push({ historyId: state.gmail.historyId, id }); };

  server.listen(0, "127.0.0.1", () => {
    state.origin = `http://127.0.0.1:${server.address().port}`;
    state.stop = () => new Promise((done) => { for (const socket of state.sockets) socket.ws.terminate(); sockets.close(); server.close(done); });
    resolve(state);
  });
});

/** Points a scratch Connect at the stand in and signs in the way the owner does: the typed command, then the browser page. */
export const signIn = async (ctx, enclavis, extra = {}) => {
  await ctx.stopConnect();
  Object.assign(ctx.env, { ENCLAVIS_CONNECT_DEPLOYMENT: enclavis.origin, ENCLAVIS_CONNECT_SIGN_IN_ORIGIN: enclavis.origin, ...extra });
  await ctx.start();
  const started = await ctx.check("sign-in", "enclavis-connect control enclavis.sign_in commit '{}' --confirm", "authorizationUrl");
  const page = JSON.stringify(JSON.parse(started.out)).match(/"authorizationUrl":"([^"]+)"/)?.[1];
  if (!page) fail("Sign in gave no page to open.", started.path);
  // The browser: the sign in page sends it back to Connect's own loopback callback.
  const opened = await fetch(page).then(async (answer) => `${answer.status} ${await answer.text()}`);
  const shown = ctx.save("sign-in-page.txt", `${opened}\n`);
  if (!opened.includes("Enclavis sign in completed.")) fail("The sign in page did not complete.", shown);
  if (!(await enclavis.waitReady())) fail(`Connect did not open its socket to Enclavis. Frames: ${enclavis.kinds.join(", ") || "none"}.`, shown);
  return [started.path, shown];
};

/**
 * The owner's set up for a mail push: sign in with the provider's sign in client set, the provider API
 * pointed at the stand in, a connection that holds the provider key, and a live webhook trigger for
 * mail_hook that Enclavis chat owns. mail_hook answers with the input it got.
 */
export const mailTrigger = async (ctx, enclavis, fixtures, provider, key) => {
  const evidence = await signIn(ctx, enclavis, provider === "gmail"
    ? { ENCLAVIS_CONNECT_GOOGLE_CLIENT_ID: "ual-client", ENCLAVIS_CONNECT_PROVIDER_API_GMAIL: enclavis.origin }
    : { ENCLAVIS_CONNECT_MICROSOFT_CLIENT_ID: "ual-client", ENCLAVIS_CONNECT_PROVIDER_API_MICROSOFT: enclavis.origin });
  const label = provider === "gmail" ? "Gmail" : "Outlook mail";
  const added = await ctx.change("add-mail-connection", "connections.add", { kind: "add_tool_source", protocol: "openapi", source: `${fixtures.origin}/openapi.json`, label, credential: { kind: "api_key", value: key } });
  if (added.result.status !== "applied") fail(`Adding ${label} was not applied.`, ...added.paths);
  // Enclavis chat is attached a moment after the sign in, on Connect's next tick.
  const attached = async () => (JSON.parse((await ctx.type("enclavis-connect control built_tools.read query '{}'")).out || "{}").harnesses ?? []).some((each) => each.agentId === "enclavis-chat");
  for (let tries = 0; tries < 40 && !(await attached()); tries += 1) await pause(500);
  const tool = { schema: "EnclavisBuiltToolV1", name: "mail_hook", description: "Prepares Today from new mail", inputSchema: { type: "object" }, source: "return { seen: input };", hosts: [], class: "read", connections: [] };
  const made = await ctx.check("add-mail-hook", `enclavis-connect control built_tools.add commit '${JSON.stringify({ text: JSON.stringify(tool), agentId: "enclavis-chat" })}' --confirm`, "mail_hook");
  const live = await ctx.check("mail-hook-live", `enclavis-connect control built_tools.decide commit '${JSON.stringify({ name: "mail_hook", version: 1, decision: "make_live" })}' --confirm`, []);
  const triggered = await ctx.check("mail-trigger", `enclavis-connect control schedules.change commit '${JSON.stringify({ op: "create", tool: "mail_hook", when: { kind: "webhook" }, agentId: "enclavis-chat" })}' --confirm`, "ScheduleChangedV1");
  const scheduleId = /\/webhooks\/([^/?"]+)/.exec(triggered.out)?.[1];
  const read = await ctx.check("mail-connections", "enclavis-connect control built_tools.read query '{}'", label);
  const connectionId = JSON.parse(read.out).publicSetup?.connections?.find((each) => each.label === label)?.connectionId;
  if (!scheduleId || !connectionId) fail(`The trigger or the ${label} connection is missing.`, triggered.path, read.path);
  return { evidence: [...evidence, ...added.paths, made.path, live.path, triggered.path, read.path], scheduleId, connectionId };
};
