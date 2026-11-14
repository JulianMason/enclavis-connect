#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createConnectClient } from "./client.js";
import { invokePackagedLifecycle } from "./internal/host/sidecar-client.js";
import { parseBrowserOpenReceiptOutput } from "./contracts/validation.js";
import { holdGrant, requestControl, requestGrant, requestAttachmentCredential } from "./internal/control/control-client.js";
import { AGENT_METADATA, agentDisplayName } from "./internal/agents/agent-adapter.js";
import type { EnclavisRoomWakeSnapshotV1 } from "./contracts/types.js";
import { runLogCommand } from "./internal/cli/log-command.js";
import { runDoctorCommand } from "./internal/cli/doctor-command.js";
import { runCredentialsCommand } from "./internal/cli/credentials-command.js";
import { runDocsCommand } from "./internal/cli/docs-command.js";

const command = process.argv[2] ?? "open";

/**
 * Codex gives an existing ChatGPT login precedence over a custom provider.
 * Connect's daemon-owned launch profile selects Connect without altering the
 * owner's normal agent login.
 */
if (!["open", "status", "token", "run", "credential-helper", "install", "start", "stop", "uninstall", "import", "room-wake", "log", "doctor", "credentials", "docs"].includes(command)) {
  console.error("Usage: enclavis-connect [open|status|docs|doctor|log|credentials prune [--apply]|token|run <harness> [arguments]|import [--all|<item>...]|room-wake [...]|install|start|stop|uninstall --preserve|--remove]");
  process.exitCode = 2;
} else if (command === "log") {
  try { process.exitCode = await runLogCommand(process.argv.slice(3)); } catch (error) { console.error(error instanceof Error ? error.message : "connectd log failed"); process.exitCode = 1; }
} else if (command === "docs") {
  process.exitCode = await runDocsCommand(process.argv.slice(3));
} else if (command === "credentials") {
  try { process.exitCode = await runCredentialsCommand(process.argv.slice(3)); } catch (error) { console.error(error instanceof Error ? error.message : "credentials prune failed"); process.exitCode = 1; }
} else if (command === "doctor") {
  process.exitCode = await runDoctorCommand(process.argv.slice(3));
} else if (command === "credential-helper") {
  const agentId = process.argv[3] === "--agent" ? process.argv[4] : undefined;
  const generation = Number(process.argv[5] === "--generation" ? process.argv[6] : NaN);
  const socketPath = process.argv[7] === "--socket" ? process.argv[8] : undefined;
  const format = process.argv.includes("--format") ? process.argv[process.argv.indexOf("--format") + 1] : "raw";
  if (!agentId || !Number.isSafeInteger(generation) || !["raw", "http-headers"].includes(format)) { console.error("credential-helper requires agent, generation, and valid format"); process.exitCode = 2; }
  else { try { const value = await requestAttachmentCredential(agentId, generation, socketPath); process.stdout.write(format === "http-headers" ? JSON.stringify({ Authorization: `Bearer ${value}` }) : value); } catch { process.exitCode = 1; } }
} else if (command === "run") {
  // Starts an attached agent. An agent that reads a credential from a named
  // environment variable and has no way to ask for one gets the pass in its
  // environment; an agent with Connect's credential helper never sees it there.
  // The pass is never written to a file and lasts exactly as long as this
  // command runs. Close this, and the pass is gone.
  const agentId = process.argv[3];
  const displayName = agentId === undefined ? undefined : agentDisplayName(agentId);
  if (displayName === undefined || agentId === undefined) {
    console.error(`Usage: enclavis-connect run <harness> [arguments]\nHarnesses Connect can start: ${AGENT_METADATA.map(([id]) => id).join(", ")}`);
    process.exitCode = 2;
  } else {
      try {
        const supplied = process.argv.slice(4);
        const held = await holdGrant(agentId, supplied);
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
                  const additions = launch.environment ?? {};
                  const grantEnvironmentVariable = launch.grantTokenEnvironmentVariable;
                  if (["ENCLAVIS_CONNECT_TOKEN", "ENCLAVIS_CONNECT_MODEL_ORIGIN", "ENCLAVIS_CONNECT_PI_EXTENSION"].some((name) => Object.prototype.hasOwnProperty.call(additions, name))) throw new Error("Connect launch environment attempted to replace its session grant");
                  const child = spawn(launch.argv[0], launch.argv.slice(1), {
                    stdio: "inherit",
                    cwd: launch.cwd,
                    env: (() => { const inherited = { ...process.env }; delete inherited.ENCLAVIS_CONNECT_PI_EXTENSION; delete inherited.ENCLAVIS_CONNECT_TOKEN; return { ...inherited, ...additions, ...(launch.connectTokenEnvironment === true ? { ENCLAVIS_CONNECT_TOKEN: held.token } : {}), ENCLAVIS_CONNECT_MODEL_ORIGIN: held.model_origin, ...(held.pi_extension_path === undefined ? {} : { ENCLAVIS_CONNECT_PI_EXTENSION: held.pi_extension_path }), ...(grantEnvironmentVariable === undefined ? {} : { [grantEnvironmentVariable]: held.token }) }; })(),
                  });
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
} else if (command === "open") {
  try {
    const receipt = parseBrowserOpenReceiptOutput(await invokePackagedLifecycle(["open"]));
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Connect browser open failed");
    process.exitCode = 1;
  }
} else if (command === "token") {
  // One line, the token alone. An agent that asks for a key by running a
  // command reads exactly this, so nothing else may share the stream.
  //
  // The agent is named, because a pass belongs to one agent: detaching that
  // agent ends it. A caller that names nothing is told which names work rather
  // than handed a pass no detach could take back.
  const agentId = process.argv[3];
  if (agentId === undefined || AGENT_METADATA.every(([id]) => id !== agentId)) {
    console.error(`Usage: enclavis-connect token <harness>\nHarnesses Connect can issue a pass for: ${AGENT_METADATA.map(([id]) => id).join(", ")}`);
    process.exitCode = 2;
  } else {
    try {
      const grant = await requestGrant(agentId);
      process.stdout.write(`${grant.token}\n`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : "connectd grant failed");
      process.exitCode = 1;
    }
  }
} else if (command === "import") {
  // No arguments shows what the owner's agents use. --all or named items imports them.
  try {
    const chosen = process.argv.slice(3);
    const preview = await requestControl("agents.import_preview", "query", {}) as { items: Array<{ itemId: string; status: string }> };
    const itemIds = chosen.includes("--all") ? preview.items.filter((item) => item.status === "new").map((item) => item.itemId) : chosen;
    const result = itemIds.length === 0 ? preview : await requestControl("agents.import", "commit", { itemIds });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "connectd import failed");
    process.exitCode = 1;
  }
} else if (command === "room-wake") {
  // The Account screen's room wake controls: agent switches, Project folder links and waiting proposals.
  const [verb = "status", first, second, third, fourth] = process.argv.slice(3).filter((word) => word !== "--yes");
  const confirmed = process.argv.includes("--yes");
  const resolve = (path: string): string => path.startsWith("/") ? path : `${process.cwd()}/${path}`;
  const change = verb === "on" || verb === "off" ? first && { agentKey: first, enabled: verb === "on" }
    : verb === "proposals" && first && (second === "on" || second === "off") ? { agentKey: first, allowProposals: second === "on" }
    : verb === "link" && first && second ? { projectId: first, folder: resolve(second) }
    : verb === "unlink" && first ? { projectId: first, folder: null }
    : (verb === "accept" || verb === "discard") && first ? { proposalId: first, decision: verb }
    : verb === "levels" && first && second && third === "remove" ? { agentKey: first, audience: second, remove: true }
    : verb === "levels" && first && second && third && fourth ? { agentKey: first, audience: second, work: third, finish: fourth, ...(confirmed ? { confirmed: true } : {}) }
    : verb === "undo" && first ? { landingId: first, undo: true } : undefined;
  if (change === undefined && verb !== "status" && verb !== "proposals" && !(verb === "levels" && first && !second)) {
    console.error("Usage: enclavis-connect room-wake [status|proposals|on <harness>|off <harness>|proposals <harness> on|off|link <projectId> <folder>|unlink <projectId>|accept <proposalId>|discard <proposalId>|levels <harness>|levels <harness> teammates|own|account:<id> read|edit|run|full ask|branch|merge [--yes]|levels <harness> account:<id> remove|undo <landingId>]");
    process.exitCode = 2;
  } else {
    try {
      const account = (change ? await requestControl("enclavis.room_wake", "commit", change) : await requestControl("enclavis.account", "query", {})) as { readonly roomWake?: EnclavisRoomWakeSnapshotV1 };
      const wake = account.roomWake;
      if (wake === undefined) process.stdout.write("Room wake starts once Connect is signed in to Enclavis.\n");
      else if (verb === "levels") {
        const agent = wake.agents.find((item) => item.agentKey === first);
        const line = (who: string, levels: { readonly work: string; readonly finish: string }) => `${who}: while it works ${levels.work}, when it finishes ${levels.finish}`;
        process.stdout.write(agent === undefined ? "That harness is not on this Mac.\n" : `${[line("Teammates", agent.teammates), line("My own requests", agent.own), ...agent.rules.map((rule) => line(`${rule.name} (account:${rule.accountId})`, rule))].join("\n")}\nLevels this harness can use for teammates: ${agent.works.join(", ")}\nLevels this harness can use for my own requests: ${agent.ownWorks.join(", ")}\n`);
      } else if (verb === "proposals") process.stdout.write(wake.proposals.length === 0 ? "No proposals are waiting.\n" : wake.proposals.map((proposal) => `Proposal ${proposal.proposalId} in ${proposal.projectName} from ${proposal.requestedBy || "a teammate"} on branch ${proposal.branch}\nChanged files: ${proposal.files.join(", ")}\n\n${proposal.diff}\n`).join("\n"));
      else process.stdout.write(`${JSON.stringify({ ...wake, proposals: wake.proposals.map(({ diff: _diff, ...proposal }) => proposal) }, null, 2)}\n`);
    } catch (error) {
      const text = error instanceof Error ? error.message : "connectd room wake failed";
      const refused = /"message":"((?:[^"\\]|\\.)*)"/.exec(text);
      console.error(refused ? JSON.parse(`"${refused[1]}"`) as string : text);
      process.exitCode = 1;
    }
  }
} else if (command === "install" || command === "start") {
  try {
    await invokePackagedLifecycle([command]);
    process.stdout.write("connectd launch agent installed and started\n");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "connectd start failed");
    process.exitCode = 1;
  }
} else if (command === "stop") {
  try {
    await invokePackagedLifecycle(["stop"]);
    process.stdout.write("connectd stopped\n");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "connectd stop failed");
    process.exitCode = 1;
  }
} else if (command === "uninstall") {
  const uninstallFlags = process.argv.slice(3);
  const removeState = uninstallFlags.length === 1 && uninstallFlags[0] === "--remove";
  const preserveState = uninstallFlags.length === 1 && uninstallFlags[0] === "--preserve";
  if (!removeState && !preserveState) {
    console.error("Usage: enclavis-connect uninstall --preserve | --remove");
    process.exitCode = 2;
  } else {
    try {
      await invokePackagedLifecycle(["uninstall", removeState ? "--remove" : "--preserve"]);
      process.stdout.write(`connectd uninstalled; state ${removeState ? "removed" : "preserved"}\n`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : "connectd uninstall failed");
      process.exitCode = 1;
    }
  }
} else {
  try {
    const status = await createConnectClient().status();
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "connectd status failed");
    process.exitCode = 1;
  }
}
