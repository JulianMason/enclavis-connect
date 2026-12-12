// Phone Pi: the owner finds a past Pi session in the phone's list under the Pi logo, opens it, has Pi
// run a shell command, and stops a long answer. Connect drives Pi in its RPC mode for each turn. The
// model is the loopback stand in in ual/lib/fixtures.mjs, or the owner's own model with a delegation.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { journeyModel, merged } from "../lib/delegation.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { phoneHarnessSteps } from "../lib/phone-harness.mjs";

export const title = "Phone Pi";
export const needs = ["opencode", "pi"];

const past = "Say hello in one short sentence.";

export const steps = phoneHarnessSteps({
  label: "Pi", harness: "pi", logo: "pi.svg", past, model: journeyModel.id,
  send: "Run the shell command `echo phone-pi-$((6*7))` and tell me what it printed", answer: /phone-pi-42/,
  setup: {
    says: "Pi answers from the loopback stand in model, or the owner's model through a delegation. One past Pi session in the work folder.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const agent = join(ctx.home, ".pi", "agent");
      // Keeps the delegation's provider, when there is one, beside the stand in.
      merged(join(agent, "models.json"), JSON.parse, (held = {}) => ({ ...held, providers: { ...held.providers, ual: { baseUrl: `${state.fixtures.origin}/v1`, api: "openai-completions", apiKey: "scratch", models: [{ id: "echo", name: "Echo" }] } } }), JSON.stringify);
      writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: journeyModel.provider, defaultModel: journeyModel.id }));
      return (await ctx.check("past-session", `pi -p "${past}"`, [], { timeoutMs: 120_000 })).path;
    },
  },
});
