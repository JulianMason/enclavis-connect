#!/usr/bin/env node
import { createConnectClient } from "./client.js";
import { invokePackagedLifecycle } from "./internal/host/sidecar-client.js";
import { parseBrowserOpenReceiptOutput } from "./contracts/validation.js";
import { requestGrant } from "./internal/control/control-client.js";

const command = process.argv[2] ?? "open";
if (!["open", "status", "token", "install", "start", "stop", "uninstall"].includes(command)) {
  console.error("Usage: enclavis-connect [open|status|token|install|start|stop|uninstall --preserve|--remove]");
  process.exitCode = 2;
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
  try {
    const grant = await requestGrant();
    process.stdout.write(`${grant.token}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "connectd grant failed");
    process.exitCode = 1;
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
