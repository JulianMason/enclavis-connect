// Phone Pi: the owner finds a past Pi session in the phone's list under the Pi logo, opens it, has Pi
// run a shell command, and stops a long answer. Connect drives Pi in its RPC mode for each turn. The
// model is the loopback stand in in ual/lib/fixtures.mjs, so no outside model runs.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFixtures } from "../lib/fixtures.mjs";
import { phoneHarnessSteps } from "../lib/phone-harness.mjs";

export const title = "Phone Pi";
export const needs = ["opencode", "pi"];

const past = "Say hello in one short sentence.";

export const steps = phoneHarnessSteps({
  label: "Pi", harness: "pi", logo: "pi.svg", past, model: "echo",
  send: "Run the shell command `echo phone-pi-ok`", answer: /^ok$/m,
  setup: {
    says: "Pi answers from the loopback stand in model. One past Pi session in the work folder.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const agent = join(ctx.home, ".pi", "agent");
      mkdirSync(agent, { recursive: true });
      writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { ual: { baseUrl: `${state.fixtures.origin}/v1`, api: "openai-completions", apiKey: "scratch", models: [{ id: "echo", name: "Echo" }] } } }));
      writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "ual", defaultModel: "echo" }));
      return (await ctx.check("past-session", `pi -p "${past}"`, [], { timeoutMs: 120_000 })).path;
    },
  },
});
