// A model delegation: the owner issues a short lived credential from the signed in Connect, so another
// Connect, or a harness elsewhere, can call this Connect's models and nothing else. The credential is never
// saved as evidence: every transcript here shows it as [delegation].
import { chmodSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail, harnesses } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { delegationProvider, readDelegation, useDelegation } from "../lib/delegation.mjs";

export const title = "Delegate this Connect's models to another Connect";
export const needs = ["opencode"];

const label = "Owner laptop";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secrets = [];
const hide = (text) => secrets.reduce((shown, [secret, name]) => shown.split(secret).join(name), String(text));
const keep = (secret, name) => { secrets.push([secret, name]); return secret; };

/** One typed line whose screen holds a secret: the evidence shows it hidden. `reveals` names the secrets it shows. */
const typed = async (ctx, name, line, reveals = () => []) => {
  const result = await ctx.type(line);
  try { for (const [secret, shownAs] of reveals(result.out)) if (secret) keep(secret, shownAs); } catch { /* not the answer expected; the check below fails */ }
  const path = ctx.save(`${name}.txt`, hide(`$ ${line}\nexit ${result.code}\n--- stdout\n${result.out}\n--- stderr\n${result.err}`));
  if (result.code !== 0) fail(`"${line}" ended with exit ${result.code}.`, path);
  return { ...result, path };
};

/** Issues a delegation with --confirm, the way a headless owner does. */
const issue = async (ctx, name, input) => {
  const done = await typed(ctx, `issue-${name}`, `enclavis-connect control tokens.change commit '${JSON.stringify({ op: "delegate", agentId: "delegation", ...input })}' --confirm`, (out) => [[JSON.parse(out).token, `[delegation ${input.name}]`]]);
  const answer = JSON.parse(done.out);
  if (answer.op !== "delegate" || !/^ecd_[A-Za-z0-9_-]{43}$/.test(answer.token ?? "")) fail("The delegation was not issued.", done.path);
  return { token: answer.token, delegation: answer.delegation, path: done.path };
};

/** One HTTP call, kept as evidence with every secret hidden. */
const call = async (ctx, name, url, { token, method = "GET", body, headers = {} } = {}) => {
  const sent = { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) };
  const answer = await fetch(url, sent);
  const text = await answer.text();
  const path = ctx.save(`${name}.txt`, hide(`${method} ${url}\nauthorization: ${token ? `Bearer ${token}` : "none"}\n${body ? `${JSON.stringify(body)}\n` : ""}--- answered ${answer.status}\n${text}`));
  return { status: answer.status, text, path };
};
const expect = (result, status, what) => { if (result.status !== status) fail(`${what} answered ${result.status}, not ${status}.`, result.path); return result.path; };

const ask = { messages: [{ role: "user", content: "Reply with the single word ok" }] };
const mcpInit = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ual", version: "1" } } };
const mcpCall = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "add_note", arguments: { text: "from a delegation" } } };
const mcpHeaders = { accept: "application/json, text/event-stream" };

export const steps = [
  {
    setup: "Connect has a stand in model and the Team notes tool service, and OpenCode is attached.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.door = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}`;
      return [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
    },
  },
  {
    user: `From the terminal: issues a delegation labelled "${label}" with --confirm, then lists delegations.`,
    see: "The answer shows the credential once, with the label and an end about an hour away. The list shows the label and no credential.",
    run: async (ctx, state) => {
      const issued = await issue(ctx, "owner-laptop", { name: label });
      state.token = issued.token; state.tokenId = issued.delegation.tokenId;
      const hour = Date.parse(issued.delegation.expiresAt) - Date.parse(issued.delegation.createdAt);
      if (issued.delegation.label !== label || hour !== 3_600_000) fail("The delegation does not have the label and the hour it should.", issued.path);
      const listed = await ctx.check("list-delegations", `enclavis-connect control tokens.read query '{"agentId":"delegation"}'`, ["ModelDelegationsV1", label]);
      if (listed.out.includes("ecd_")) fail("The list shows a credential.", listed.path);
      return [issued.path, listed.path];
    },
  },
  {
    user: "From another program: lists the models and asks one with the credential.",
    see: "The list names the stand in model, and the model answers ok.",
    run: async (ctx, state) => {
      const models = await call(ctx, "delegation-models", `${state.door}/v1/models`, { token: state.token });
      expect(models, 200, "The model list");
      state.model = JSON.parse(models.text).data?.[0]?.id;
      if (!state.model) fail("The model list is empty.", models.path);
      const before = state.fixtures.model.calls.length;
      const answer = await call(ctx, "delegation-ask", `${state.door}/v1/chat/completions`, { token: state.token, method: "POST", body: { model: state.model, ...ask } });
      expect(answer, 200, "The model call");
      if (JSON.parse(answer.text).choices?.[0]?.message?.content !== "ok" || state.fixtures.model.calls.length !== before + 1) fail("The model did not answer ok through Connect.", answer.path);
      return [models.path, answer.path];
    },
  },
  {
    user: "From the terminal: reads usage and the delegation list.",
    see: `Usage names the caller "${label} (delegation)". The ledger holds the call under the delegation, and the list counts one call.`,
    run: async (ctx, state) => {
      const to = new Date(Date.now() + 60_000).toISOString(); const from = new Date(Date.now() - 3_600_000).toISOString();
      const usage = await ctx.check("usage", `enclavis-connect control invocations.usage query '${JSON.stringify({ from, to, groupBy: "harness", calls: 10 })}'`, [`${label} (delegation)`]);
      const ledger = await ctx.check("ledger", `sqlite3 "${join(ctx.data, "connect.sqlite")}" "SELECT attachment_id, lifecycle_state FROM invocations WHERE attachment_id = 'grant:delegation:${state.tokenId}'"`, [`grant:delegation:${state.tokenId}|`]);
      const listed = await ctx.check("list-after-call", `enclavis-connect control tokens.read query '{"agentId":"delegation"}'`, ["\"calls\": 1", "\"lastUsedAt\": \"20"]);
      return [usage.path, ledger.path, listed.path];
    },
  },
  {
    user: "From another program: tries Connect's tools, MCP, an artifact and control with the credential.",
    see: "Each answers 403. The same MCP call with a harness pass answers 200, a call with no credential answers 401, and no note was saved.",
    run: async (ctx, state) => {
      const pass = (await typed(ctx, "harness-pass", "enclavis-connect token opencode", (out) => [[out.trim(), "[harness pass]"]])).out.trim();
      const paths = [
        expect(await call(ctx, "refused-mcp", `${state.door}/mcp`, { token: state.token, method: "POST", body: mcpInit, headers: mcpHeaders }), 403, "MCP with the delegation"),
        expect(await call(ctx, "refused-tool", `${state.door}/mcp`, { token: state.token, method: "POST", body: mcpCall, headers: mcpHeaders }), 403, "A tool call with the delegation"),
        expect(await call(ctx, "refused-artifact", `${state.door}/artifacts/00000000-0000-4000-8000-000000000000`, { token: state.token }), 403, "An artifact with the delegation"),
        expect(await call(ctx, "refused-control", `${state.door}/v1/control/action`, { token: state.token, method: "POST", body: { schema: "connect.control.v1", actionId: "tokens.read", operation: "query", input: { agentId: "delegation" } } }), 403, "Control with the delegation"),
        expect(await call(ctx, "control-harness-pass-mcp", `${state.door}/mcp`, { token: pass, method: "POST", body: mcpInit, headers: mcpHeaders }), 200, "MCP with a harness pass"),
        expect(await call(ctx, "control-no-credential", `${state.door}/mcp`, { method: "POST", body: mcpInit, headers: mcpHeaders }), 401, "MCP with no credential"),
      ];
      if (state.fixtures.notes.saved.length !== 0) fail("A note was saved.", paths);
      return paths;
    },
  },
  {
    user: "From the terminal: turns the control API on with --confirm, then asks it the same question with the delegation and with the owner's key.",
    see: "The delegation is refused with 401, as no key. The owner's key gets the delegation list.",
    run: async (ctx, state) => {
      const on = await typed(ctx, "api-on", `enclavis-connect control product.api commit '{"op":"on"}' --confirm`, (out) => [[JSON.parse(out).key, "[owner key]"]]);
      const opened = JSON.parse(on.out);
      if (!opened.on || !opened.key) fail("The control API did not turn on.", on.path);
      const url = `http://127.0.0.1:${opened.port}/v1/control/action`;
      const question = { schema: "connect.control.v1", actionId: "tokens.read", operation: "query", input: { agentId: "delegation" } };
      // The control API takes the owner's key alone, so it refuses the delegation as no key at all.
      const refused = await call(ctx, "control-api-delegation", url, { token: state.token, method: "POST", body: question });
      expect(refused, 401, "The control API with the delegation");
      const owner = await call(ctx, "control-api-owner", url, { token: opened.key, method: "POST", body: question });
      expect(owner, 200, "The control API with the owner's key");
      if (!owner.text.includes(label)) fail("The owner's key did not get the delegation list.", owner.path);
      return [on.path, refused.path, owner.path];
    },
  },
  {
    user: "A journey's harnesses use the delegation from a file: OpenCode, Pi and Codex each ask the model through it.",
    see: "A file readable by others is refused. With mode 0600 each harness answers ok, and the ledger holds their calls under the delegation.",
    run: async (ctx, state) => {
      const file = join(ctx.dir, "delegation");
      writeFileSync(file, `${state.token}\n`, { mode: 0o644 }); chmodSync(file, 0o644);
      const url = `${state.door}/v1`;
      let refused = "";
      try { readDelegation(file); } catch (error) { refused = error.message; }
      const refusal = ctx.save("file-0644.txt", hide(`mode ${(statSync(file).mode & 0o777).toString(8)}\n${refused}`));
      if (!refused.includes("0600")) fail("A file readable by others was not refused.", refusal);
      chmodSync(file, 0o600);
      const models = await useDelegation(ctx, { file, url });
      const configs = [".config/opencode/opencode.json", ".pi/agent/models.json", ".codex/config.toml"].map((name) => join(ctx.home, name));
      const shown = ctx.save("harness-settings.txt", hide(configs.map((path) => { try { return `# ${path}\n${readFileSync(path, "utf8")}`; } catch { return `# ${path}\n(none)`; } }).join("\n")));
      if (!models.includes(`${delegationProvider}/${state.model}`)) fail("The helper did not offer the delegated model.", shown);
      const before = state.fixtures.model.calls.length;
      const opencode = await ctx.check("opencode-delegated", `opencode run -m ${delegationProvider}/${state.model} "Reply with the single word ok"`, [/^ok\s*$/m], { timeoutMs: 180_000 });
      const paths = [refusal, shown, opencode.path];
      if (harnesses().pi) paths.push((await ctx.check("pi-delegated", `pi -p --no-session --provider ${delegationProvider} --model ${state.model} "Reply with the single word ok"`, [/^ok\s*$/m], { timeoutMs: 180_000 })).path);
      if (harnesses().codex) paths.push((await ctx.check("codex-delegated", `codex exec --skip-git-repo-check -c model_provider=${delegationProvider} -m ${state.model} "Reply with the single word ok"`, [/^ok\s*$/m], { timeoutMs: 180_000 })).path);
      const asked = state.fixtures.model.calls.length - before;
      const ledger = await ctx.check("ledger-harnesses", `sqlite3 "${join(ctx.data, "connect.sqlite")}" "SELECT COUNT(*) FROM invocations WHERE attachment_id = 'grant:delegation:${state.tokenId}'"`);
      const rows = Number(ledger.out.trim());
      if (asked < paths.length - 2 || rows < 1 + paths.length - 2) fail(`The harnesses made ${asked} model calls and the ledger holds ${rows} delegation calls.`, [...paths, ledger.path]);
      state.file = file;
      return [...paths, ledger.path];
    },
  },
  {
    user: `From the terminal: revokes "${label}" by its label, then the other program asks again.`,
    see: "Before the revoke the model list answers 200. After it, the list and the model call answer 401.",
    run: async (ctx, state) => {
      const before = expect(await call(ctx, "before-revoke", `${state.door}/v1/models`, { token: state.token }), 200, "The model list before the revoke");
      const revoked = await ctx.check("revoke", `enclavis-connect control tokens.change commit '${JSON.stringify({ op: "revoke", agentId: "delegation", tokenId: label })}' --confirm`, ["\"revoked\": true"]);
      return [before, revoked.path,
        expect(await call(ctx, "after-revoke-models", `${state.door}/v1/models`, { token: state.token }), 401, "The model list after the revoke"),
        expect(await call(ctx, "after-revoke-ask", `${state.door}/v1/chat/completions`, { token: state.token, method: "POST", body: { model: state.model, ...ask } }), 401, "The model call after the revoke")];
    },
  },
  {
    user: "From the terminal: issues a one minute delegation, uses it, and asks again after it ends.",
    see: "It answers 200 while it lasts and 401 after its end. The list no longer shows it.",
    run: async (ctx, state) => {
      const issued = await issue(ctx, "one-minute", { name: "One minute", lifetimeMs: 60_000 });
      const live = expect(await call(ctx, "one-minute-live", `${state.door}/v1/chat/completions`, { token: issued.token, method: "POST", body: { model: state.model, ...ask } }), 200, "The one minute delegation while it lasts");
      await pause(Math.max(0, Date.parse(issued.delegation.expiresAt) - Date.now()) + 2_000);
      const ended = expect(await call(ctx, "one-minute-ended", `${state.door}/v1/chat/completions`, { token: issued.token, method: "POST", body: { model: state.model, ...ask } }), 401, "The one minute delegation after its end");
      const listed = await ctx.check("list-after-end", `enclavis-connect control tokens.read query '{"agentId":"delegation"}'`, ["ModelDelegationsV1"]);
      if (listed.out.includes("One minute") || listed.out.includes(label)) fail("The list still shows an ended delegation.", listed.path);
      return [issued.path, live, ended, listed.path];
    },
  },
  {
    user: "Looks through the run folder's evidence, Connect's log and the harness settings for any credential.",
    see: "No credential shows anywhere. The same search finds the label, so it reads those files.",
    run: async (ctx, state) => {
      rmSync(state.file);
      const files = [...readdirSync(ctx.evidence).map((name) => join(ctx.evidence, name)), join(ctx.dir, "daemon.log"),
        ...[".config/opencode/opencode.json", ".pi/agent/models.json", ".codex/config.toml"].map((name) => join(ctx.home, name))];
      const texts = files.map((path) => { try { return [path, readFileSync(path, "utf8")]; } catch { return [path, ""]; } });
      const leaks = texts.filter(([, text]) => secrets.some(([secret]) => text.includes(secret))).map(([path]) => path);
      const found = texts.filter(([, text]) => text.includes(label)).length;
      const report = ctx.save("credential-search.txt", `searched ${texts.length} files for ${secrets.length} credentials\nfiles holding a credential: ${leaks.length}\n${leaks.join("\n")}\nfiles holding the label "${label}": ${found}\n`);
      if (leaks.length > 0) fail("A credential shows in the run folder.", report, leaks);
      if (found === 0) fail("The search did not find the label, so it did not read the files.", report);
      return report;
    },
  },
];
