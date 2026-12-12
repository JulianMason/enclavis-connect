// Hermes at its newest major version, attached to Connect, uses a connected tool when asked in plain words.
// Hermes 1.0 serves every ask from one long lived gateway, so the person asks again on the gateway the
// attach check started, and once more on a gateway they started themselves, outside Connect.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { askSteps, harnessToolSteps } from "../lib/harness-tool-journey.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Hermes uses a Connect tool";
export const needs = [];

const version = process.env.UAL_HERMES_VERSION ?? "1.0.2";
// The vendor's own installer, told to take the newest stable release and to ask nothing.
const installer = "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash -s -- --channel stable --non-interactive --skip-browser --skip-computer-use --no-gateway-service";
const ask = (words) => `enclavis-connect run hermes -z "${words}"`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The gateway serving this scratch home, as Hermes records it, and only while it runs. */
const gatewayOf = (ctx) => {
  try {
    const state = JSON.parse(readFileSync(join(ctx.home, ".hermes/gateway_state.json"), "utf8"));
    if (state.gateway_state !== "running" || state.hermes_home !== join(ctx.home, ".hermes")) return undefined;
    process.kill(state.pid, 0);
    return state.pid;
  } catch { return undefined; }
};
/** Ends this scratch home's gateway by its own pid, never through Hermes' service commands, which reach the account's real one. */
const stopGateway = async (ctx) => {
  const pid = gatewayOf(ctx); if (pid === undefined) return;
  process.kill(pid, "SIGTERM");
  for (let tries = 0; tries < 40 && gatewayOf(ctx) === pid; tries += 1) await pause(500);
};
const gatewayLine = (ctx, said) => ctx.save(`${said}.txt`, `${readFileSync(join(ctx.home, ".hermes/gateway_state.json"), "utf8")}\n`);

const [setup, attach, ...rest] = harnessToolSteps({
  name: "Hermes", agentId: "hermes", version, how: "with the Hermes installer, in their home",
  install: async (ctx) => [
    (await ctx.check("install", installer, [], { timeoutMs: 900_000 })).path,
    (await ctx.check("installed-version", "~/.local/bin/hermes --version", version)).path,
  ],
  ask,
});

export const steps = [
  setup, attach,
  {
    user: "Looks at the Hermes gateway after the attach.",
    see: "The gateway Hermes started for Connect's checks is still running.",
    run: async (ctx, state) => {
      ctx.onStop(() => stopGateway(ctx));
      state.gateway = gatewayOf(ctx);
      if (state.gateway === undefined) fail("No Hermes gateway runs after the attach checks.", gatewayLine(ctx, "gateway-after-attach"));
      return gatewayLine(ctx, "gateway-after-attach");
    },
  },
  ...rest,
  {
    user: "Asks Hermes again while that same gateway is still up.",
    see: "The gateway from the checks served the first ask and is still the one running.",
    run: async (ctx, state) => {
      const path = gatewayLine(ctx, "gateway-after-first-ask");
      if (gatewayOf(ctx) !== state.gateway) fail("The first ask did not run on the gateway the checks started.", path);
      return path;
    },
  },
  ...askSteps({ name: "Hermes", ask, note: "book the demo room for Tuesday", saved: 2, tag: "-again" }),
  {
    user: "Stops that gateway and starts Hermes' gateway themselves, without any of Connect's settings: hermes gateway run.",
    see: "A new Hermes gateway runs for this home.",
    run: async (ctx, state) => {
      if (gatewayOf(ctx) !== state.gateway) fail("The second ask did not run on the gateway the checks started.", gatewayLine(ctx, "gateway-after-second-ask"));
      await stopGateway(ctx);
      if (gatewayOf(ctx) !== undefined) fail("The gateway from the checks did not stop.", gatewayLine(ctx, "gateway-not-stopped"));
      const log = join(ctx.evidence, "owner-gateway.log");
      ctx.spawn("/usr/bin/env", ["-u", "ENCLAVIS_CONNECT_DATA_DIR", "-u", "ENCLAVIS_CONNECT_SIDECAR", "-u", "ENCLAVIS_CONNECT_HEADLESS", join(ctx.home, ".local/bin/hermes"), "gateway", "run"], { log });
      for (let tries = 0; tries < 120 && gatewayOf(ctx) === undefined; tries += 1) await pause(500);
      state.ownerGateway = gatewayOf(ctx);
      if (state.ownerGateway === undefined || state.ownerGateway === state.gateway) fail("Hermes' own gateway did not start.", log);
      return [gatewayLine(ctx, "owner-gateway"), log];
    },
  },
  ...askSteps({ name: "Hermes", ask, note: "send the board pack on Monday", saved: 3, tag: "-owner-gateway" }),
  {
    user: "Looks at the gateway once more.",
    see: "The gateway the person started served that ask.",
    run: async (ctx, state) => {
      const path = gatewayLine(ctx, "gateway-after-owner-ask");
      if (gatewayOf(ctx) !== state.ownerGateway) fail("The last ask did not run on the person's own gateway.", path);
      return path;
    },
  },
];
