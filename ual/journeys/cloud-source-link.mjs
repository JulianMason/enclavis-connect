// The Enclavis team cloud's own tools in Connect (docs/contracts/cloud-source-v1.md). The cloud, paired and linked as in
// cloud-pair, sends sources.pass over its sealed link, and Connect adds the cloud's MCP source with that pass as its bearer.
// The cloud here is a loopback stand in that keeps the cloud's contract: 401 with no pass or a bad one, 403 with an Origin
// header, a journal by clientRequestId and ordinal, one ask per run, EnclavisApprovalRequiredV1 for a change that needs a
// person's yes, the real answer on the same call after a yes and "A person declined this change. Nothing was done." after
// a no. UAL is the Other MCP app and runs code mode programs. The passes never reach a log, an answer or evidence.
import { createDecipheriv, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fail, freePort, repo } from "../lib/scratch.mjs";
import { steps as pairing } from "./cloud-pair.mjs";
import { cloud } from "./cloud-connections.mjs";
import { attach, rows, trust, until } from "./schedule-recovery-live.mjs";

export const title = "The Enclavis team cloud's own tools in Connect";
export const needs = [];

const client = join(repo, "ual/lib/cloud-client.mjs");
const PATH = "/cloud/v1/source/mcp";
const DECLINED = "A person declined this change. Nothing was done.";
const workspace = { workspaceId: "ws_ual_team", workspaceName: "Scratch team" };
const tool = (name) => `scratch_team_from_enclavis.${name}`;
const label = "Scratch team, from Enclavis";
const hour = () => new Date(Date.now() + 3_600_000).toISOString();
const members = { members: [{ userId: "u_ada", name: "Ada" }, { userId: "u_bo", name: "Bo" }] };
const tools = [
  { name: "members_list", title: "List members", description: "Lists the workspace's members.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: { type: "object", required: ["members"], properties: { members: { type: "array" } } } },
  { name: "settings_rename", title: "Rename the workspace", description: "Renames the workspace. A person says yes first.", inputSchema: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
    outputSchema: { type: "object", required: ["name"], properties: { name: { type: "string" } } } },
];

/** The stand in cloud. It keeps each pass it gave and notes which one each request carried, never the pass itself. */
const startCloud = async () => {
  const port = await freePort();
  const stand = { origin: `http://127.0.0.1:${port}`, passes: [], seen: [], journal: new Map(), asks: new Map(), ran: [] };
  const ok = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, isError: false });
  const said = (text) => ({ content: [{ type: "text", text }], isError: true });
  const approval = (ask) => ({ content: [{ type: "text", text: `This waits for a person's yes in Enclavis: ${ask.summary}` }], structuredContent: { schema: "EnclavisApprovalRequiredV1", askId: ask.askId, summary: ask.summary }, isError: false });
  const run = ({ name, arguments: input }) => { stand.ran.push({ tool: name, input }); return ok(name === "members_list" ? members : { name: input.name }); };
  const call = (params) => {
    const meta = params._meta ?? {};
    const runId = typeof meta.clientRequestId === "string" && meta.clientRequestId !== "" ? meta.clientRequestId : `direct-${randomBytes(6).toString("hex")}`;
    const key = `${runId}#${meta.clientRequestId ? meta.ordinal : 1}`, input = JSON.stringify(params.arguments ?? {});
    const held = stand.journal.get(key);
    if (held !== undefined && (held.name !== params.name || held.input !== input)) return said("The program changed.");
    if (held?.result !== undefined) return held.result;
    const ask = held === undefined ? undefined : stand.asks.get(held.askId);
    if (ask?.decision === "deny") return said(DECLINED);
    if (ask?.decision === "approve") return (held.result = run(params));
    if (ask !== undefined) return approval(ask);
    if (params.name === "members_list") { const result = run(params); stand.journal.set(key, { name: params.name, input, result }); return result; }
    // Every waiting call of one run shares one ask.
    const open = [...stand.asks.values()].find((each) => each.runId === runId && each.decision === undefined)
      ?? { askId: `ask_${randomBytes(8).toString("hex")}`, runId, summary: `Rename the workspace to ${params.arguments?.name}` };
    stand.asks.set(open.askId, open);
    stand.journal.set(key, { name: params.name, input, askId: open.askId });
    return approval(open);
  };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const reply = (status, value) => { response.writeHead(status, { "content-type": "application/json" }); response.end(value === undefined ? "" : JSON.stringify(value)); };
      const bearer = request.headers.authorization ?? "";
      const pass = stand.passes.findIndex((each) => bearer === `Bearer ${each.pass}` && Date.parse(each.expiresAt) > Date.now());
      let message = {};
      try { message = JSON.parse(body || "{}"); } catch { /* answered below */ }
      const note = { method: message.method, tool: message.params?.name, meta: message.params?._meta, pass: pass < 0 ? (bearer === "" ? "none" : "unknown") : `pass ${pass + 1}`, origin: request.headers.origin !== undefined };
      stand.seen.push(note);
      if (new URL(request.url, stand.origin).pathname !== PATH || request.method !== "POST") return reply(404, { error: "not_found" });
      if (note.origin) return reply(403, { error: "origin_refused" });
      if (pass < 0) return reply(401, { error: "unauthorized" });
      if (message.id === undefined) return reply(202);
      const result = message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Enclavis", version: "ual" } }
        : message.method === "tools/list" ? { tools }
        : message.method === "tools/call" ? call(message.params ?? {}) : undefined;
      reply(200, result === undefined ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } } : { jsonrpc: "2.0", id: message.id, result });
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  stand.stop = () => new Promise((resolve) => server.close(resolve));
  return stand;
};

/** sources.pass from the cloud's own link. The evidence names the pass by number only. */
const sendPass = (ctx, state, name, input, number) => cloud(ctx, state, name, "sources.pass", "commit", input, { ...input, pass: `[pass ${number}, not written]` });
const newPass = (state, expiresAt = hour()) => { const pass = randomBytes(32).toString("base64url"); state.stand.passes.push({ pass, expiresAt }); return pass; };
const calls = (state, from) => state.stand.seen.slice(from).filter((each) => each.method === "tools/call");
const evidence = (ctx, state, name, extra = {}) => ctx.save(`${name}.json`, `${JSON.stringify({ seen: state.stand.seen, ran: state.stand.ran, ...extra }, null, 2)}\n`);
/** One code mode program from the Other MCP app, as it sends it. */
const execute = async (state, code) => {
  state.id = (state.id ?? 10) + 1;
  const response = await fetch(state.mcp.endpoint, { method: "POST", headers: state.mcp.headers, redirect: "error", signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({ jsonrpc: "2.0", id: state.id, method: "tools/call", params: { name: "execute", arguments: { code } } }) });
  return JSON.stringify(await response.json());
};
const program = (body) => `try { ${body} } catch (error) { return { refused: String(error && error.message || error) }; }`;
const rename = (name) => program(`return await catalogue.invoke({ path: "${tool("settings_rename")}", input: { name: "${name}" } });`);
const waitingAsk = (state, name) => until(`the cloud to hold ${name}`, () => [...state.stand.journal.values()].find((each) => each.input === JSON.stringify({ name }) && each.askId !== undefined)?.askId, 60_000, 200);
const settle = async (ctx, state, name, askId, decision) => {
  state.stand.asks.get(askId).decision = decision;
  const settled = await cloud(ctx, state, name, "asks.settled", "commit", { askId, decision });
  if (settled.status !== 200) fail(`Connect did not answer asks.settled ${decision} with 200.`, settled.path);
  return settled.path;
};
const sourceRows = (ctx) => rows(ctx, "SELECT connection_id, lifecycle_state, credential_locator, label FROM tool_connections WHERE account_label LIKE 'enclavis-source:%'");
const listed = async (ctx, name) => {
  const status = await ctx.check(name, "enclavis-connect control product.status query '{}'");
  const source = JSON.parse(status.out).product.connections.toolSources.find((each) => each.label === label);
  return { source, tools: source?.detail?.operations.map((each) => each.operationKey ?? each.label) ?? [], path: status.path };
};
/** What the credential store holds for one locator, opened as Connect opens it. */
const stored = (ctx, account) => {
  const entries = JSON.parse(readFileSync(join(ctx.data, "credentials.sealed"), "utf8"));
  if (entries[account] === undefined) return undefined;
  const bytes = Buffer.from(entries[account], "base64");
  const decipher = createDecipheriv("aes-256-gcm", readFileSync(join(ctx.data, "credential-key")), bytes.subarray(0, 12)).setAAD(Buffer.from(account));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
};
/** Every file of the run that holds this text, read as bytes. */
const holding = (dir, text) => {
  const found = [];
  const walk = (path) => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info?.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
    else if (info?.isFile() && info.size < 256 * 1024 * 1024 && readFileSync(path).includes(text)) found.push(path);
  };
  walk(dir);
  return found;
};

export const beforeStart = async (ctx, state) => {
  state.stand = await startCloud();
  ctx.onStop(() => state.stand.stop());
  ctx.env.ENCLAVIS_CONNECT_SCRATCH_CLOUD_ORIGIN = state.stand.origin;
};

export const steps = [
  pairing[0],
  pairing[1],
  {
    setup: "UAL is attached as the Other MCP app, and its changes do not wait for the owner's yes in Connect, so only the cloud's own asks wait.",
    run: async (ctx, state) => [...await attach(ctx, async (mcp) => { state.mcp = mcp; return []; }), (await trust(ctx, "ask_changes", false, "harness:external-mcp-client")).path],
  },
  {
    user: "The cloud sends sources.pass over its sealed link: its source url, the workspace and a pass for an hour.",
    see: "Connect answers 200 with nothing in it. Connections lists \"Scratch team, from Enclavis\" with members_list and settings_rename. The cloud saw Connect read its tools with pass 1 and no Origin header.",
    run: async (ctx, state) => {
      state.pass1 = newPass(state);
      const sent = await sendPass(ctx, state, "sources-pass-first", { url: `${state.stand.origin}${PATH}`, ...workspace, pass: state.pass1, expiresAt: hour() }, 1);
      if (sent.status !== 200 || JSON.stringify(sent.body) !== "{}") fail("Connect did not answer sources.pass with 200 and nothing else.", sent.path);
      const shown = await listed(ctx, "source-listed");
      const seen = evidence(ctx, state, "cloud-saw-discovery");
      if (!["members_list", "settings_rename"].every((name) => shown.tools.includes(name))) fail("Connections does not list the cloud's tools.", sent.path, shown.path);
      if (!state.stand.seen.some((each) => each.method === "tools/list" && each.pass === "pass 1") || state.stand.seen.some((each) => each.origin || each.pass !== "pass 1")) fail("Connect did not read the tools with pass 1 alone.", seen);
      return [sent.path, shown.path, seen];
    },
  },
  {
    user: "A code mode program calls members_list twice.",
    see: "Both calls answer with Ada and Bo. The cloud saw one clientRequestId with ordinals 1 and 2, and a doer label that ends \"in Connect\".",
    run: async (ctx, state) => {
      const from = state.stand.seen.length;
      const answer = await execute(state, program(`const first = await catalogue.invoke({ path: "${tool("members_list")}", input: {} }); const second = await catalogue.invoke({ path: "${tool("members_list")}", input: {} }); return { first, second };`));
      const said = ctx.save("program-members.json", answer);
      const made = calls(state, from), seen = evidence(ctx, state, "cloud-saw-members");
      if ((answer.match(/u_ada/g) ?? []).length < 2) fail("The program did not get the members twice.", said);
      if (made.length !== 2 || made[0].meta?.clientRequestId !== made[1].meta?.clientRequestId || made.map((each) => each.meta?.ordinal).join() !== "1,2"
        || !made.every((each) => /^.{1,190} in Connect$/.test(each.meta?.doer ?? ""))) fail("The cloud did not see one run with ordinals 1 and 2.", said, seen);
      return [said, seen];
    },
  },
  {
    user: "A program renames the workspace to North. The cloud holds it for a person's yes; the person says yes in Enclavis, and the cloud sends asks.settled approve.",
    see: "The program gets the new name, North. The cloud saw the same call twice, with the same clientRequestId and ordinal, and ran the rename once.",
    run: async (ctx, state) => {
      const from = state.stand.seen.length;
      const answering = execute(state, rename("North"));
      const settled = await settle(ctx, state, "asks-settled-approve", await waitingAsk(state, "North"), "approve");
      const said = ctx.save("program-north.json", await answering);
      const made = calls(state, from), seen = evidence(ctx, state, "cloud-saw-north");
      if (!said || !readFileSync(said, "utf8").includes('\\"name\\":\\"North\\"') && !readFileSync(said, "utf8").includes('"name":"North"')) fail("The program did not get the renamed workspace.", said, seen);
      if (made.length !== 2 || made.some((each) => each.meta?.clientRequestId !== made[0].meta?.clientRequestId || each.meta?.ordinal !== 1)) fail("Connect did not send the same call again.", seen);
      if (state.stand.ran.filter((each) => each.input?.name === "North").length !== 1) fail("The cloud did not run the rename once.", seen);
      return [settled, said, seen];
    },
  },
  {
    user: "A program renames the workspace to South, and nobody answers in Enclavis while the program waits.",
    see: "After about 45 seconds the program gets EnclavisApprovalRequiredV1 with its askId and summary, whole, with no output check failure. When the person later says yes, Connect sends the call again by itself, and the cloud runs the rename.",
    run: async (ctx, state) => {
      const from = state.stand.seen.length;
      const answer = await execute(state, rename("South"));
      const said = ctx.save("program-south.json", answer);
      const askId = [...state.stand.journal.values()].find((each) => each.input === JSON.stringify({ name: "South" }))?.askId;
      if (askId === undefined || !answer.includes("EnclavisApprovalRequiredV1") || !answer.includes(askId) || answer.includes("refused")) fail("The program did not get the cloud's approval answer whole.", said);
      const settled = await settle(ctx, state, "asks-settled-approve-later", askId, "approve");
      await until("the cloud to run South", () => state.stand.ran.some((each) => each.input?.name === "South"), 60_000, 200);
      const made = calls(state, from), seen = evidence(ctx, state, "cloud-saw-south");
      if (made.length !== 2 || made[1].meta?.clientRequestId !== made[0].meta?.clientRequestId || made[1].meta?.ordinal !== made[0].meta?.ordinal || made[1].pass !== "pass 1") fail("The later send was not the same call with the newest pass.", seen);
      return [said, settled, seen];
    },
  },
  {
    user: "A program renames the workspace to West, and the person says no in Enclavis; the cloud sends asks.settled deny.",
    see: `The program gets "${DECLINED}" The cloud never runs the rename.`,
    run: async (ctx, state) => {
      const answering = execute(state, rename("West"));
      const settled = await settle(ctx, state, "asks-settled-deny", await waitingAsk(state, "West"), "deny");
      const said = ctx.save("program-west.json", await answering);
      const seen = evidence(ctx, state, "cloud-saw-west");
      if (!readFileSync(said, "utf8").includes(DECLINED)) fail("The program did not get the decline.", said, seen);
      if (state.stand.ran.some((each) => each.input?.name === "West")) fail("The cloud ran a declined change.", seen);
      return [settled, said, seen];
    },
  },
  {
    user: "The cloud sends a new pass for the same workspace before the first one runs out.",
    see: "Connect answers 200 and keeps one source. The next program call carries pass 2. Pass 1 still opens the cloud until its own expiry.",
    run: async (ctx, state) => {
      state.pass2 = newPass(state);
      const sent = await sendPass(ctx, state, "sources-pass-refresh", { url: `${state.stand.origin}${PATH}`, ...workspace, pass: state.pass2, expiresAt: hour() }, 2);
      if (sent.status !== 200) fail("Connect did not take the new pass.", sent.path);
      const from = state.stand.seen.length;
      const said = ctx.save("program-after-refresh.json", await execute(state, program(`return await catalogue.invoke({ path: "${tool("members_list")}", input: {} });`)));
      const made = calls(state, from), connect = state.stand.seen.slice(from);
      const old = await fetch(`${state.stand.origin}${PATH}`, { method: "POST", headers: { authorization: `Bearer ${state.pass1}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ual", version: "1" } } }) });
      const seen = evidence(ctx, state, "cloud-saw-refresh", { passOneStillOpens: old.status });
      if (made.length !== 1 || made[0].pass !== "pass 2" || connect.some((each) => each.pass !== "pass 2")) fail("Connect did not use the newest pass alone.", said, seen);
      if (old.status !== 200 || sourceRows(ctx).filter((row) => row.lifecycle_state !== "disconnected").length !== 1) fail("The refresh did not keep one source and the old pass.", seen);
      return [sent.path, said, seen];
    },
  },
  {
    user: "Others try to hand Connect a pass: the member's Enclavis web (a paired phone) and a local program on the Mac. The cloud sends an other origin url, a wrong path, an expired pass and a pass with no workspace.",
    see: "The web gets 403 connect_local_only for sources.pass and asks.settled, the local program gets unknown_action, and each of the cloud's faults gets a 400 that names it. The source and its pass do not change.",
    run: async (ctx, state) => {
      const fake = (url = `${state.stand.origin}${PATH}`, more = {}) => ({ url, ...workspace, pass: randomBytes(32).toString("base64url"), expiresAt: hour(), ...more });
      const web = {};
      for (const [actionId, input] of [["sources.pass", fake()], ["asks.settled", { askId: "ask_x", decision: "approve" }]]) web[actionId] = await state.browser.evaluate(`control(${JSON.stringify(actionId)}, "commit", ${JSON.stringify(input)})`);
      const webPath = ctx.save("web-refused.json", JSON.stringify(web, null, 2));
      const local = await ctx.check("local-refused", `enclavis-connect control sources.pass commit '${JSON.stringify({ ...fake(), pass: "local-program-pass-not-a-real-one-xxxxxxxxxxxxx" })}'`, [], { code: "any" });
      const faults = [
        ["other-origin", fake(`https://elsewhere.example${PATH}`), "origin of the linked cloud"],
        ["wrong-path", fake(`${state.stand.origin}/cloud/v1/other`), "path /cloud/v1/source/mcp"],
        ["expired", fake(undefined, { expiresAt: new Date(Date.now() - 60_000).toISOString() }), "The pass has expired."],
        ["no-workspace", (({ workspaceId: _gone, ...rest }) => rest)(fake()), "Send url, workspaceId"],
      ];
      const paths = [webPath, local.path];
      for (const [name, input, words] of faults) {
        const sent = await sendPass(ctx, state, `refused-${name}`, input, "refused");
        paths.push(sent.path);
        if (sent.status !== 400 || !String(sent.body?.message).includes(words)) fail(`The ${name} pass was not refused with a 400 that names it.`, sent.path);
      }
      if (web["sources.pass"]?.status !== 403 || web["asks.settled"]?.status !== 403 || JSON.stringify(web).split("connect_local_only").length !== 3) fail("The web was not refused.", webPath);
      if (!`${local.out}${local.err}`.includes("unknown_action")) fail("The local program was not refused.", local.path);
      const [row] = sourceRows(ctx);
      if (sourceRows(ctx).length !== 1 || stored(ctx, row.credential_locator) !== state.pass2) fail("A refused pass changed the source.", ...paths);
      return paths;
    },
  },
  {
    user: "The member turns the link off, so the cloud removes itself (POST /device/forget on its own link).",
    see: "The cloud's source leaves Connections with its tools, and the credential store no longer holds its pass.",
    run: async (ctx, state) => {
      const [row] = sourceRows(ctx);
      if (stored(ctx, row.credential_locator) !== state.pass2) fail("The credential store did not hold the newest pass before the link ended.");
      const forgot = await ctx.check("cloud-forgets-itself", `node '${client}' forget '${state.first.dir}'`, "DeviceForgottenV1");
      await until("the source to end", () => sourceRows(ctx).every((each) => each.lifecycle_state === "disconnected"), 15_000, 200);
      const shown = await listed(ctx, "source-gone");
      const left = rows(ctx, "SELECT count(*) AS n FROM tool_catalogue WHERE connection_id = ?", row.connection_id)[0].n;
      if (shown.source !== undefined || left !== 0 || sourceRows(ctx).some((each) => each.credential_locator !== null) || stored(ctx, row.credential_locator) !== undefined) fail("The source or its pass outlived the link.", forgot.path, shown.path);
      return [forgot.path, shown.path];
    },
  },
  {
    setup: "Every file of the run, Connect's data, its log and all evidence, is read for the text of each pass.",
    run: async (ctx, state) => {
      const found = { pass1: holding(ctx.dir, state.pass1), pass2: holding(ctx.dir, state.pass2), control: holding(ctx.dir, label).length };
      const path = ctx.save("pass-search.json", JSON.stringify(found, null, 2));
      if (found.control === 0) fail("The search did not find the source's label, so it reads nothing.", path);
      if (found.pass1.length + found.pass2.length !== 0) fail("A pass was written to a file.", path);
      return path;
    },
  },
];
