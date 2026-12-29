// Linked web seat: the Enclavis web that a Link Enclavis press paired runs the window's own actions
// with no press on the Mac. It reads Connect's providers, adds a model with a key, which reads back, and
// starts a device code plan sign in, in full and by the plan's name, and gets the page and code to show.
// The Mac opens nothing. A ChatGPT or Claude plan sign
// in is refused: those sign in through the agent. The relay stays on the Mac, logins come back with
// names only, and a login change needs a passkey. An ordinary phone is refused all of it, as before.
// The web is Node 24 with sealed-link-web over the real relay. The model and the sign in address are
// loopback stand ins: no model runs and no provider is asked. The snapshot over the link names this
// computer as its owner named it, so the web need not say "Your computer".
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { startFixtures } from "../lib/fixtures.mjs";
import { pause, relay } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
import { takeSeat } from "../lib/window-seat.mjs";
import { pairPhone, phone } from "./cloud-computer-pair.mjs";
import { linkEnclavis } from "./linked-web-authority.mjs";

export const title = "The linked Enclavis web runs the window's actions";
export const needs = [];

const WEB = "Enclavis web";
const USER_CODE = "UAL-7Q4K";
const VERIFY = "https://sign-in.example/device";

/** A plan's sign in address on this Mac: it hands out a device code, and the token stays pending. */
const signInAddress = () => new Promise((resolve) => {
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    const device = request.url.endsWith("/device/code");
    response.writeHead(device ? 200 : 400, { "content-type": "application/json" });
    response.end(JSON.stringify(device ? { device_code: "ual-device-code-private", user_code: USER_CODE, verification_uri: VERIFY, expires_in: 900, interval: 5 } : { error: "authorization_pending" }));
  });
  server.listen(0, "127.0.0.1", () => resolve({ origin: `http://127.0.0.1:${server.address().port}`, asked, stop: () => new Promise((done) => server.close(done)) }));
});
/** Prepare, then commit the same plan, both over one link. */
const prepareCommit = async (ctx, link, name, actionId, input) => {
  const prepared = await phone(ctx, link, `${name}-prepare`, actionId, "prepare", input);
  const plan = prepared.body ?? {};
  const committed = await phone(ctx, link, `${name}-commit`, actionId, "commit", { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" });
  return { prepared, committed, plan };
};
/** This computer's name as its owner set it: the ComputerName on a Mac, else the host name without .local. */
const ownName = () => {
  let named = "";
  if (process.platform === "darwin") try { named = execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], { encoding: "utf8" }).trim(); } catch {}
  return named || hostname().replace(/\.local$/i, "");
};
const said = (answer) => `${answer.status} ${answer.body?.error?.code ?? answer.body?.error ?? answer.body?.status ?? answer.body?.state ?? ""}`.trim();

export const steps = [
  {
    setup: "A loopback model service and a loopback plan sign in address. Pi holds a stand in ChatGPT plan sign in in its own file. Connect restarts with its window beside it, the window takes its seat, Connect points at the relay with the phone remote on. Any `open` Connect would run on this Mac writes to a log.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.signIn = await signInAddress();
      ctx.onStop(() => state.signIn.stop());
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      ctx.env.ENCLAVIS_CONNECT_SCRATCH_PLAN_SIGN_IN = state.signIn.origin;
      state.opened = join(ctx.dir, "opened.log");
      writeFileSync(join(ctx.bin, "open"), `#!/bin/sh\necho "$@" >> '${state.opened}'\n`, { mode: 0o755 });
      mkdirSync(join(ctx.home, ".pi/agent"), { recursive: true, mode: 0o700 });
      writeFileSync(join(ctx.home, ".pi/agent/auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access: "ual-pi-access", expires: Date.now() + 86_400_000 } }), { mode: 0o600 });
      await ctx.stopConnect();
      const started = await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      if (state.seat.status !== 200) fail("The window did not get its seat.", ctx.save("seat.txt", `${state.seat.status}\n${state.seat.text ?? ""}`));
      const relayed = await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      for (let tries = 0; tries < 60 && JSON.parse((await ctx.type("enclavis-connect devices list")).out || "{}").listening !== true; tries += 1) await pause(500);
      const on = await ctx.check("phone-on", "enclavis-connect devices phone on --confirm");
      return [started, relayed.path, on.path];
    },
  },
  {
    user: `In the window: presses Link Enclavis, and the web pairs as ${WEB} with its passkey. Then an ordinary phone pairs with enclavis-connect devices phone pair --confirm.`,
    see: "Both are paired.",
    run: async (ctx, state) => {
      state.web = await linkEnclavis(ctx, state);
      state.phone = await pairPhone(ctx, "ordinary", "Ordinary phone");
      return [...state.web.paths, ...state.phone.paths];
    },
  },
  {
    user: "Over the link: providers.read query, then connections.snapshot query. The ordinary phone sends the same providers.read.",
    see: "The link gets the providers: Anthropic signs in through the agent Claude Code and has no plan, OpenAI through Codex, xAI has a Grok plan that can sign in from the web, Google Gemini an Antigravity plan that cannot. The Codex way names the plan profile of the found Pi sign in. The ordinary phone gets 403 connect_local_only.",
    run: async (ctx, state) => {
      const read = await phone(ctx, state.web.link, "link-providers", "providers.read", "query", {});
      const byId = Object.fromEntries((read.body?.providers ?? []).map((each) => [each.id, each]));
      const ways = (id) => JSON.stringify(byId[id]?.ways ?? null);
      const plans = (read.body?.providers ?? []).flatMap((each) => each.ways).filter((way) => way.kind === "plan");
      if (read.status !== 200 || ways("anthropic") !== JSON.stringify([{ kind: "api_key" }, { kind: "agent", harness: "Claude Code" }]) || ways("openai") !== JSON.stringify([{ kind: "api_key" }, { kind: "agent", harness: "Codex", profile: "codex_subscription", product: "ChatGPT" }]) || ways("xai") !== JSON.stringify([{ kind: "api_key" }, { kind: "plan", profile: "xai_grok", product: "Grok", switchOn: true, overLink: true }]) || byId.google_gemini?.ways?.find((way) => way.kind === "plan")?.overLink !== false || plans.some((way) => way.profile.endsWith("_subscription"))) fail("providers.read over the link did not list the providers with their ways.", read.path);
      const found = await phone(ctx, state.web.link, "link-found-sign-ins", "connections.snapshot", "query", {});
      const pi = found.body?.harnessSignIns?.find((row) => row.source === "pi_codex");
      const agent = (read.body?.providers ?? []).flatMap((each) => each.ways).find((way) => way.kind === "agent" && way.profile === pi?.profile);
      if (found.status !== 200 || pi === undefined || agent?.harness !== "Codex" || agent.product !== pi.plan) fail("No agent way names the plan profile of the found Pi sign in.", read.path, found.path);
      const ordinary = await phone(ctx, state.phone.link, "ordinary-providers", "providers.read", "query", {});
      if (said(ordinary) !== "403 connect_local_only") fail("The ordinary phone was not refused providers.read.", ordinary.path);
      return [read.path, found.path, ordinary.path];
    },
  },
  {
    user: "Over the link: connections.snapshot query.",
    see: "The snapshot carries computer.name, and it is the name this computer's owner gave it: scutil --get ComputerName on a Mac, else the host name.",
    run: async (ctx, state) => {
      const read = await phone(ctx, state.web.link, "link-computer", "connections.snapshot", "query", {});
      const named = read.body?.computer?.name;
      if (read.status !== 200 || typeof named !== "string" || named === "" || named !== ownName()) fail("The snapshot over the link does not name this computer as its owner named it.", read.path);
      return [read.path];
    },
  },
  {
    user: "Over the link: connections.add prepare {add_model, the loopback service, Linked key models, an API key}, then commit that plan.",
    see: "The plan commits as applied with no ask on the Mac, and connections.snapshot over the link lists Linked key models.",
    run: async (ctx, state) => {
      const input = { kind: "add_model", provider: "openai-compatible", endpoint: `${state.fixtures.origin}/v1`, label: "Linked key models", credential: { kind: "api_key", value: "ual-linked-key" } };
      const { prepared, committed } = await prepareCommit(ctx, state.web.link, "link-add-key", "connections.add", input);
      if (prepared.status !== 200 || committed.status !== 200 || committed.body?.status !== "applied") fail("Adding a model with a key over the link was not applied.", prepared.path, committed.path);
      const read = await phone(ctx, state.web.link, "link-add-key-read", "connections.snapshot", "query", {});
      if (!read.body?.models?.some((each) => each.label === "Linked key models")) fail("The link does not read Linked key models back.", read.path);
      state.addKey = input;
      return [prepared.path, committed.path, read.path];
    },
  },
  {
    user: "The ordinary phone sends the same connections.add prepare.",
    see: "403 connect_local_only, as before.",
    run: async (ctx, state) => {
      const sent = await phone(ctx, state.phone.link, "ordinary-add-key", "connections.add", "prepare", { ...state.addKey, label: "Ordinary key models" });
      if (said(sent) !== "403 connect_local_only") fail("The ordinary phone was not refused adding a model.", sent.path);
      return [sent.path];
    },
  },
  {
    user: "Over the link: connections.add prepare {add_model, a device code plan at the loopback sign in address}, commit it, then commit the same plan again.",
    see: `Each commit answers authorization_pending with the page ${VERIFY} and the code ${USER_CODE}, and no device code. The Mac opens nothing.`,
    run: async (ctx, state) => {
      const input = { kind: "add_model", provider: "Stand in plan", endpoint: `${state.fixtures.origin}/v1`, label: "Linked plan", credential: { kind: "oauth", provider: "Stand in plan", subscriptionProfile: "generic_oauth", authorizationEndpoint: `${state.signIn.origin}/device/code`, tokenEndpoint: `${state.signIn.origin}/token`, clientId: "ual-client", scopes: [], grant: "device_code" } };
      const { prepared, committed, plan } = await prepareCommit(ctx, state.web.link, "link-plan", "connections.add", input);
      await pause(1_000);
      const again = await phone(ctx, state.web.link, "link-plan-poll", "connections.add", "commit", { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" });
      for (const answer of [committed, again]) {
        const body = answer.body ?? {};
        if (answer.status !== 200 || body.status !== "authorization_pending" || body.authorizationUrl !== VERIFY || body.userCode !== USER_CODE || JSON.stringify(body).includes("ual-device-code-private")) fail("The plan sign in over the link did not answer the page and code to show.", prepared.path, answer.path);
      }
      const opened = existsSync(state.opened) ? readFileSync(state.opened, "utf8") : "";
      const seen = ctx.save("link-plan-host.txt", `sign in address asked:\n${state.signIn.asked.join("\n")}\nopen on the Mac:\n${opened || "(nothing)"}\n`);
      if (opened !== "") fail("Connect opened something on the Mac.", seen);
      return [prepared.path, committed.path, again.path, seen];
    },
  },
  {
    user: "Over the link: connections.add prepare {add_model, the loopback service, Linked Grok, credential {kind plan, profile xai_grok}}, then commit it.",
    see: `The plan names xAI, and the commit answers authorization_pending with the page ${VERIFY} and the code ${USER_CODE}. Connect asked the plan's own device code path, here at the loopback stand in.`,
    run: async (ctx, state) => {
      const input = { kind: "add_model", endpoint: `${state.fixtures.origin}/v1`, label: "Linked Grok", credential: { kind: "plan", profile: "xai_grok" } };
      const { prepared, committed } = await prepareCommit(ctx, state.web.link, "link-plan-named", "connections.add", input);
      const body = committed.body ?? {};
      if (prepared.status !== 200 || !JSON.stringify(prepared.body ?? {}).includes("xAI") || committed.status !== 200 || body.status !== "authorization_pending" || body.authorizationUrl !== VERIFY || body.userCode !== USER_CODE || JSON.stringify(body).includes("ual-device-code-private")) fail("A plan named by its id over the link did not answer the page and code to show.", prepared.path, committed.path);
      if (!state.signIn.asked.includes("POST /oauth2/device/code")) fail("Connect did not ask the plan's own device code path.", ctx.save("link-plan-named-asked.txt", state.signIn.asked.join("\n")));
      return [prepared.path, committed.path];
    },
  },
  {
    user: "Over the link: connections.add prepare {add_model, a ChatGPT plan sign in}, then {add_model, credential {kind plan, profile codex_subscription}}, then the same with claude_subscription.",
    see: "The ChatGPT asks answer 409 sign_in_through_agent: Sign in through the agent instead. The Claude plan answers 400 invalid_control_input, as Connect has no Claude plan sign in.",
    run: async (ctx, state) => {
      const sent = await phone(ctx, state.web.link, "link-codex-plan", "connections.add", "prepare", { kind: "add_model", provider: "OpenAI", endpoint: "https://chatgpt.com/backend-api/codex", credential: { kind: "oauth", provider: "OpenAI", subscriptionProfile: "codex_subscription", authorizationEndpoint: "https://auth.openai.com/oauth/authorize", tokenEndpoint: "https://auth.openai.com/oauth/token", clientId: "ual-client", scopes: [] } });
      if (sent.status !== 409 || sent.body?.error !== "sign_in_through_agent" || !String(sent.body?.message).startsWith("Sign in through the agent instead.")) fail("A ChatGPT plan sign in over the link was not refused with the agent's words.", sent.path);
      const codex = await phone(ctx, state.web.link, "link-codex_subscription", "connections.add", "prepare", { kind: "add_model", credential: { kind: "plan", profile: "codex_subscription" } });
      if (codex.status !== 409 || codex.body?.error !== "sign_in_through_agent") fail("A codex_subscription plan named by its id over the link was not refused.", codex.path);
      const claude = await phone(ctx, state.web.link, "link-claude_subscription", "connections.add", "prepare", { kind: "add_model", credential: { kind: "plan", profile: "claude_subscription" } });
      if (said(claude) !== "400 invalid_control_input") fail("A claude_subscription plan named by its id over the link was not refused as invalid input.", claude.path);
      return [sent.path, codex.path, claude.path];
    },
  },
  {
    user: "Over the link: devices.relay commit {wss://relay.example/relay}.",
    see: "403 connect_local_only.",
    run: async (ctx, state) => {
      const sent = await phone(ctx, state.web.link, "link-relay", "devices.relay", "commit", { address: "wss://relay.example/relay" });
      if (said(sent) !== "403 connect_local_only") fail("The link was not refused the relay.", sent.path);
      return [sent.path];
    },
  },
  {
    user: "Over the link: logins.read, then logins.change commit {allow_all, off} with no passkey answer. The ordinary phone sends the same logins.read.",
    see: "logins.read answers with no secret in it. The change gets 428 phone_presence_required with a challenge. The ordinary phone gets 403 connect_local_only.",
    run: async (ctx, state) => {
      const read = await phone(ctx, state.web.link, "link-logins-read", "logins.read", "query", {});
      const text = JSON.stringify(read.body ?? {});
      if (read.status !== 200 || read.body?.schema !== "LoginsStatusV1" || /"(password|secret|value|recoveryKit|token)"/.test(text)) fail("logins.read over the link did not answer, or carries a secret field.", read.path);
      const change = await phone(ctx, state.web.link, "link-logins-change", "logins.change", "commit", { op: "allow_all", on: false });
      if (change.status !== 428 || change.body?.error?.code !== "phone_presence_required" || typeof change.body?.presence?.challenge !== "string") fail("A login change over the link was taken without a passkey.", change.path);
      const ordinary = await phone(ctx, state.phone.link, "ordinary-logins-read", "logins.read", "query", {});
      if (said(ordinary) !== "403 connect_local_only") fail("The ordinary phone was not refused logins.", ordinary.path);
      return [read.path, change.path, ordinary.path];
    },
  },
];
