import { spawn } from "node:child_process";
import { closeSync, fstatSync, readSync } from "node:fs";
import { constants } from "node:os";
import { holdGrant, PROJECT_SEAT_ENV } from "../control/control-client.js";
import { memoryModeNamed } from "../agents/memory-mode.js";
import { AGENT_METADATA, agentDisplayName, agentIdNamed, launchEnvironmentFor } from "../agents/agent-adapter.js";
import { CODEX_PROJECT_TOKEN_ENV, codexProjectArguments, codexRefusal } from "../agents/adapters/codex.js";
import { runDroidHosted } from "./droid-host.js";

const forwarded: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

// A trusted owner launcher keeps a random 32-byte secret per conversation. Never pass it in argv, env or the project.
function mailboxHeader(mode: string) {
  if (!fstatSync(3).isFIFO()) throw new Error();
  const bytes = Buffer.alloc(65);
  try {
    let n = 0;
    while (n < bytes.length) {
      const count = readSync(3, bytes, n, bytes.length-n, null);
      if (!count) break;
      n += count;
    }
    const proof = bytes.subarray(0,n).toString("utf8");
    if (!/^[a-f0-9]{64}$/.test(proof)) throw new Error();
    // The runtime can allocate its own FIFO at 3. Only close a proven launcher pipe.
    closeSync(3);
    return `${mode}.${proof}`;
  } finally { bytes.fill(0); }
}

/** `enclavis-connect run <harness> [arguments]`, also served by connectd so Connect can start a harness in a Terminal window. */
export const runAgentCommand = async (argv: readonly string[]): Promise<void> => {
  const mail = argv[0] === "--mailbox-new" ? "new" : argv[0] === "--mailbox-resume" ? "resume" : undefined;
  const given = mail ? argv.slice(1) : argv;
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
        // Arguments that would take Codex off Connect's route are refused here, with the reason, before any pass exists.
        const refused = agentId === "codex" ? codexRefusal(supplied) : undefined;
        if (refused !== undefined) { console.error(refused); process.exitCode = 1; return; }
        // The folder this runs in names the project the harness works in, when the person registered one that holds it.
        let mailbox: string | undefined;
        if (mail) {
          try { mailbox = mailboxHeader(mail); }
          catch { console.error("Private mail requires the owner launcher's dedicated capability pipe on descriptor 3."); process.exitCode = 1; return; }
        }
        const held = await holdGrant(agentId, supplied, memoryFlag, undefined, undefined, process.cwd(), mailbox);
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
                  // Connect hosts Droid, so it answers each ask Droid makes before a command or a change.
                  if (agentId === "droid") {
                    handedOver = true;
                    void runDroidHosted(launch.argv, env, process.cwd()).then((code) => { held.release(); process.exitCode = code; });
                    return;
                  }
                  // The harness works in the folder the person ran this from, as if they had started it themselves.
                  const child = spawn(launch.argv[0], [...codexSeat === undefined ? [] : codexProjectArguments, ...launch.argv.slice(1)], { stdio: "inherit", cwd: process.cwd(), env });
                  handedOver = true;
                  // A runner that starts the harness through this command stops it the same way: each stop reaches the harness, and its exit comes back as is.
                  const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
                  for (const signal of forwarded) process.on(signal, forward);
                  child.on("error", () => { held.release(); console.error(`Connect could not start ${displayName}.`); process.exitCode = 1; });
                  child.on("close", (code, signal) => {
                    held.release();
                    for (const each of forwarded) process.off(each, forward);
                    process.exitCode = code ?? 128 + (signal === null ? 0 : constants.signals[signal]);
                  });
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
