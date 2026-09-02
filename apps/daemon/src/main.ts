#!/usr/bin/env node
import { composeProductionHost, isProductionStartupCleanupError } from "../../../packages/connect/src/internal/composition/compose.js";
import { runLifecycleCommand } from "./lifecycle.js";
import { createDaemonStopController } from "./stop-controller.js";
import { runDaemon } from "./daemon-runner.js";

void runDaemon({
  args: process.argv.slice(2),
  runLifecycle: runLifecycleCommand,
  start: composeProductionHost,
  isRetainedStartupCleanup: isProductionStartupCleanupError,
  report: (message, error) => { console.error(message, error ?? ""); },
  ready: (message) => { console.log(message); },
  setExitCode: (code) => { process.exitCode = code; },
  wait: async (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  signals: process,
  createStop: (host) => createDaemonStopController({
    close: () => host.close(),
    stopped: (stoppedSignal) => { console.log(`connectd stopped signal=${stoppedSignal}`); },
    exit: (code) => process.exit(code),
  }),
}).catch((error: Error) => {
  console.error("connectd failed to start", error);
  process.exitCode = 1;
});
