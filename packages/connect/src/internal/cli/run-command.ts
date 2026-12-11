import { spawn } from "node:child_process";
import { onPath } from "../agents/adapters/agent-binary.js";
import { holdGrant, PROJECT_SEAT_ENV } from "../control/control-client.js";
import { memoryModeNamed } from "../agents/memory-mode.js";
import { AGENT_METADATA, agentDisplayName, agentIdNamed, launchEnvironmentFor } from "../agents/agent-adapter.js";
import { CODEX_PROJECT_TOKEN_ENV, codexProjectArguments } from "../agents/adapters/codex.js";

export const runNativeClaude = async (args: readonly string[]): Promise<number> => {
  const binary = onPath("claude", process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH ?? process.env.PATH ?? "");
  if (!binary) { console.error("Install Claude Code first. Connect could not find claude."); return 1; }
  if (process.env.ENCLAVIS_CONNECT_ATTACHED || process.env.ENCLAVIS_CONNECT_MODEL_ORIGIN || process.env.ANTHROPIC_BASE_URL) {
    console.error("Start native Claude Code from a terminal without a model route.");
    return 1;
  }
  return new Promise<number>((resolve) => {
    const child = spawn(binary, args, { stdio: "inherit" });
    child.once("error", () => { console.error("Connect could not start Claude Code."); resolve(1); });
    child.once("close", (code) => resolve(code ?? 1));
  });
};

/** `enclavis-connect run <harness> [arguments]`, also served by connectd so Connect can start a harness in a Terminal window. */
export const runAgentCommand = async (given: readonly string[]): Promise<void> => {
  // `--memory private|learn-only` before the harness name keeps this session out of Brain.
  const memoryFlag = given[0] === "--memory" ? given[1] : given[0]?.startsWith("--memory=") === true ? given[0].slice("--memory=".length) : undefined;
  const args = given[0] === "--memory" ? given.slice(2) : memoryFlag === undefined ? given : given.slice(1);
  if ((given[0] === "--memory" || memoryFlag !== undefined) && memoryModeNamed(memoryFlag) === undefined) { console.error("Usage: enclavis-connect run --memory private|learn-only <harness> [arguments]"); process.exitCode = 2; return; }
  // Starts an attached agent. An agent that reads a credential from a named
  // environment variable and has no way to ask for one gets the pass in its
  // environment; an agent with Connect's credential helper never sees it there.
  // The pass is never written to a file and lasts exactly as long as this
  // command runs. Close this, and the pass is gone.
  const agentId = args[0] === undefined ? undefined : agentIdNamed(args[0]);
  const displayName = agentId === undefined ? undefined : agentDisplayName(agentId);
  if (displayName === undefined || agentId === undefined) {
    console.error(`Usage: enclavis-connect run [--memory private|learn-only] <harness> [arguments]\nHarnesses Connect can start: ${AGENT_METADATA.map(([, name]) => name).join(", ")}`);
    process.exitCode = 2;
  } else {
      try {
        const supplied = args.slice(1);
        // The folder this runs in names the project the harness works in, when the person registered one that holds it.
        const held = await holdGrant(agentId, supplied, memoryFlag, undefined, undefined, process.cwd());
        if (held.project !== undefined) console.error(`${displayName} works in the project ${held.project.name}.`);
        // A pass this command issued and did not hand over is a pass nobody is
        // using, so it goes back at once rather than sitting live until it runs
        // out. Only a started agent keeps it, and only until that agent ends.
        let handedOver = false;
        try {
          // A pass is only for an agent this daemon is attached to. An agent
          // pointed at some other address would send the pass straight there, so
          // what this agent will actually read is checked first, and the pass is
          // given back rather than handed over.
          const launch = held.launch;
          if (launch === undefined) { console.error(`${displayName} is not attached to Connect. Attach it in Connect first.`); process.exitCode = 1; }
          else {
                if (!held.isCurrent()) throw new Error("connectd session grant ended before the harness could start");
                try {
                  const codexSeat = agentId === "codex" ? held.project?.seat : undefined;
                  const env = launchEnvironmentFor(launch, held.token, { ENCLAVIS_CONNECT_MODEL_ORIGIN: held.model_origin, ...(held.pi_extension_path === undefined ? {} : { ENCLAVIS_CONNECT_PI_EXTENSION: held.pi_extension_path }), ...(held.project === undefined ? {} : { [PROJECT_SEAT_ENV]: `${agentId}:${held.project.seat}` }), ...(codexSeat === undefined ? {} : { [CODEX_PROJECT_TOKEN_ENV]: codexSeat }) }, ["ENCLAVIS_CONNECT_PI_EXTENSION", PROJECT_SEAT_ENV, CODEX_PROJECT_TOKEN_ENV]);
                  // The harness works in the folder the person ran this from, as if they had started it themselves.
                  const child = spawn(launch.argv[0], [...codexSeat === undefined ? [] : codexProjectArguments, ...launch.argv.slice(1)], { stdio: "inherit", cwd: process.cwd(), env });
                  handedOver = true;
                  child.on("error", () => { held.release(); console.error(`Connect could not start ${displayName}.`); process.exitCode = 1; });
                  child.on("close", (code) => { held.release(); process.exitCode = code ?? 1; });
                } catch {
                  console.error(`${displayName} launch profile could not be prepared.`);
                  process.exitCode = 1;
                }
          }
        } finally {
          if (!handedOver) held.release();
        }
      } catch (error) {
        console.error(error instanceof Error ? error.message : "connectd session grant failed");
        process.exitCode = 1;
      }
  }
};
