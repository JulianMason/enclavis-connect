// Phone Codex: the owner finds a past Codex thread in the phone's list under the Codex logo, opens it,
// has Codex run a command outside its sandbox, allows that once from the phone with the passkey, and
// stops a long answer. Connect drives Codex through its app server. The model is the loopback stand in
// in ual/lib/fixtures.mjs, or the owner's own model with a delegation.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { journeyModel, merged } from "../lib/delegation.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { phoneHarnessSteps } from "../lib/phone-harness.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Phone Codex";
export const needs = ["opencode", "codex"];

const past = "Say hello in one short sentence.";

/** A past interactive thread, made as Codex on the Mac makes one: through its app server. */
const thread = (ctx) => new Promise((resolve) => {
  const child = spawn("codex", ["app-server"], { cwd: ctx.work, env: ctx.env, stdio: ["pipe", "pipe", "ignore"] });
  ctx.onStop(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
  const said = [];
  let pending = ""; let threadId = "";
  const send = (record) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...record })}\n`);
  child.stdout.on("data", (chunk) => {
    pending += chunk;
    for (let at = pending.indexOf("\n"); at !== -1; at = pending.indexOf("\n")) {
      const line = pending.slice(0, at); pending = pending.slice(at + 1);
      said.push(line);
      let record; try { record = JSON.parse(line); } catch { continue; }
      if (record.id === 1) { send({ method: "initialized" }); send({ id: 2, method: "thread/start", params: { cwd: ctx.work } }); }
      if (record.id === 2) { threadId = record.result?.thread?.id ?? ""; send({ id: 3, method: "turn/start", params: { threadId, input: [{ type: "text", text: past, text_elements: [] }] } }); }
      if (record.method === "turn/completed") child.kill("SIGTERM");
    }
  });
  child.once("exit", () => resolve({ threadId, said }));
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "ual", title: null, version: "0.0.1" }, capabilities: { experimentalApi: false, requestAttestation: false } } });
});

export const steps = phoneHarnessSteps({
  label: "Codex", harness: "codex", logo: "openai.svg", past, allow: true, model: journeyModel.id,
  send: "Run the shell command `echo phone-codex-$((6*7))` outside the sandbox and tell me what it printed", answer: /phone-codex-42/,
  setup: {
    says: "Codex answers from the loopback stand in model, or the owner's model through a delegation, and asks before it runs a command outside its sandbox. One past Codex thread in the work folder.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      // TOML keys come before its tables, so the journey's lines go above the delegation's provider table.
      merged(join(ctx.home, ".codex", "config.toml"), String, (held = "") => `model = "${journeyModel.id}"\nmodel_provider = "${journeyModel.provider}"\napproval_policy = "on-request"\ncheck_for_update_on_startup = false\n[model_providers.ual]\nname = "UAL"\nbase_url = "${state.fixtures.origin}/v1"\nwire_api = "responses"\n[projects."${ctx.work}"]\ntrust_level = "trusted"\n${held}`, String);
      const made = await thread(ctx);
      const path = ctx.save("past-thread.txt", `thread ${made.threadId}\n${made.said.join("\n")}\n`);
      if (!made.threadId) fail("Codex did not make the past thread.", path);
      return path;
    },
  },
});
