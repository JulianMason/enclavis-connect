#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnectClient } from "./client.js";
import { invokePackagedLifecycle } from "./internal/host/sidecar-client.js";
import { parseBrowserOpenReceiptOutput } from "./contracts/validation.js";
import { holdGrant, requestGrant, requestAttachmentCredential } from "./internal/control/control-client.js";
import { createAgentAdapters } from "./internal/agents/adapters/index.js";
import { prepareAgentLaunchEnvironment } from "./internal/agents/launch-environment.js";

const command = process.argv[2] ?? "open";

/**
 * Codex gives an existing ChatGPT login precedence over a custom provider.
 * Connect's launch uses a disposable copy of its attached configuration, so
 * the short-lived local grant can select Connect without altering that login.
 */
const isolatedCodexHome = (agentId: string, configPath: string): string | undefined => {
  if (agentId !== "codex") return undefined;
  const home = mkdtempSync(join(tmpdir(), "enclavis-connect-codex-"));
  try {
    const source = readFileSync(configPath, "utf8");
    const blocks = source.match(/# >>> enclavis-connect: managed lines, do not edit >>>[\s\S]*?# <<< enclavis-connect: end of managed lines <<</g);
    if (blocks === null || blocks.length === 0) throw new Error("missing Connect-managed Codex configuration");
    // The launch profile needs only the configuration Connect owns. Copying the
    // owner's complete profile would make its unrelated plugins and login state
    // part of a Connect session.
    writeFileSync(join(home, "config.toml"), `${blocks.join("\n")}\n`, { mode: 0o600 });
    return home;
  } catch (error) {
    void rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw error;
  }
};

const removeIsolatedCodexHome = async (home: string | undefined): Promise<void> => {
  if (home === undefined) return;
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
};

if (!["open", "status", "token", "run", "credential-helper", "install", "start", "stop", "uninstall"].includes(command)) {
  console.error("Usage: enclavis-connect [open|status|token|run <agent> [arguments]|install|start|stop|uninstall --preserve|--remove]");
  process.exitCode = 2;
} else if (command === "credential-helper") {
  const agentId = process.argv[3] === "--agent" ? process.argv[4] : undefined;
  const generation = Number(process.argv[5] === "--generation" ? process.argv[6] : NaN);
  const socketPath = process.argv[7] === "--socket" ? process.argv[8] : undefined;
  const format = process.argv.includes("--format") ? process.argv[process.argv.indexOf("--format") + 1] : "raw";
  if (!agentId || !Number.isSafeInteger(generation) || !["raw", "http-headers"].includes(format)) { console.error("credential-helper requires agent, generation, and valid format"); process.exitCode = 2; }
  else { try { const value = await requestAttachmentCredential(agentId, generation, socketPath); process.stdout.write(format === "http-headers" ? JSON.stringify({ Authorization: `Bearer ${value}` }) : value); } catch { process.exitCode = 1; } }
} else if (command === "run") {
  // Starts an attached agent with its pass in its environment.
  //
  // This exists for agents that read a credential from a named environment
  // variable and have no way to ask for one. The pass is never written to a
  // file: it is put into the child's environment here and it lasts exactly as
  // long as this command runs. Close this, and the pass is gone.
  const agentId = process.argv[3];
  const adapter = createAgentAdapters().find((candidate) => candidate.agentId === agentId);
  if (adapter === undefined) {
    console.error(`Usage: enclavis-connect run <agent> [arguments]\nAgents Connect can start: ${createAgentAdapters().map((candidate) => candidate.agentId).join(", ")}`);
    process.exitCode = 2;
  } else {
    const installation = await adapter.detect();
    if (installation === undefined) {
      console.error(`${adapter.displayName} is not installed on this machine.`);
      process.exitCode = 1;
    } else {
      try {
        const held = await holdGrant(adapter.agentId);
        // A pass this command issued and did not hand over is a pass nobody is
        // using, so it goes back at once rather than sitting live until it runs
        // out. Only a started agent keeps it, and only until that agent ends.
        let handedOver = false;
        try {
          // A pass is only for an agent this daemon is attached to. An agent
          // pointed at some other address would send the pass straight there, so
          // what this agent will actually read is checked first, and the pass is
          // given back rather than handed over.
          const source = await adapter.readSource(installation);
          if (!adapter.holdsConnect(source, held.model_origin)) {
            console.error(`${adapter.displayName} on this machine is not attached to Connect. Attach it in Connect first.`);
            process.exitCode = 1;
          } else {
            const supplied = process.argv.slice(4);
            const prepared = adapter.launchArguments?.(installation, source, supplied, { piExtensionPath: held.pi_extension_path });
            const arguments_ = prepared ?? supplied;
            // An adapter that needs to select its own model must be able to
            // reject an owner-supplied provider/model override.  A pass may
            // only enter a child once the exact configured route is known.
            if (adapter.launchArguments !== undefined && prepared === undefined) {
              console.error(`${adapter.displayName} launch arguments would bypass its Enclavis Connect model selection.`);
              process.exitCode = 1;
            } else {
              const launchEnvironment = prepareAgentLaunchEnvironment({ adapter, request: { installation, source, modelOrigin: held.model_origin, grantToken: held.token }, inherited: process.env, piExtensionPath: held.pi_extension_path });
              if (launchEnvironment === undefined) {
                console.error(`${adapter.displayName} launch environment could not select its Enclavis Connect model.`);
                process.exitCode = 1;
              } else {
                if (!held.isCurrent()) throw new Error("connectd session grant ended before the agent could start");
                let profile: string | undefined;
                try {
                  profile = isolatedCodexHome(adapter.agentId, installation.configPath);
                  const child = spawn(installation.binaryPath, arguments_, {
                    stdio: "inherit",
                    // The owner's own environment, because this is the owner's own agent
                    // doing the owner's own work, plus the one thing Connect adds.
                    env: profile === undefined ? launchEnvironment : { ...launchEnvironment, HOME: profile, CODEX_HOME: profile },
                  });
                  handedOver = true;
                  child.on("error", () => { held.release(); void removeIsolatedCodexHome(profile); console.error(`Connect could not start ${adapter.displayName}.`); process.exitCode = 1; });
                  child.on("close", (code) => { held.release(); void removeIsolatedCodexHome(profile).finally(() => { process.exitCode = code ?? 1; }); });
                } catch {
                  await removeIsolatedCodexHome(profile);
                  console.error(`${adapter.displayName} launch profile could not be prepared.`);
                  process.exitCode = 1;
                }
              }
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
  if (createAgentAdapters().every((candidate) => candidate.agentId !== agentId)) {
    console.error(`Usage: enclavis-connect token <agent>\nAgents Connect can issue a pass for: ${createAgentAdapters().map((candidate) => candidate.agentId).join(", ")}`);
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
