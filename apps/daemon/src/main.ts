import { composeProductionHost, isProductionStartupCleanupError } from "../../../packages/connect/src/internal/composition/compose.js";
import { runLifecycleCommand } from "./lifecycle.js";
import { createDaemonStopController, endOwnProcessGroup } from "./stop-controller.js";
import { runDaemon } from "./daemon-runner.js";
import { requestAttachmentCredential } from "../../../packages/connect/src/internal/control/control-client.js";
import { runAgentCommand } from "../../../packages/connect/src/internal/cli/run-command.js";
import { runConnectCommand } from "../../../packages/connect/src/internal/cli/connect-command.js";
import { runOwnerCommand } from "../../../packages/connect/src/internal/cli/owner-command.js";
import { runHarnessHook } from "../../../packages/connect/src/internal/cli/harness-hook-command.js";
import { stopProbes } from "../../../packages/connect/src/internal/agents/adapters/agent-binary.js";
import { isSea } from "node:sea";
import { isAbsolute } from "node:path";

/** Started by bootstrap.ts once its bounded fatal handler is installed; `markServing` tells it the daemon has served. */
export const startDaemon = (markServing: () => void): void => {
if (process.argv[2] === "credential-helper") {
  const agent = process.argv[3] === "--agent" ? process.argv[4] : undefined;
  const generation = process.argv[5] === "--generation" ? Number(process.argv[6]) : NaN;
  const formatAt = process.argv.indexOf("--format");
  const format = formatAt < 0 ? "raw" : process.argv[formatAt + 1];
  const socketAt = process.argv.indexOf("--socket");
  const socket = socketAt < 0 ? undefined : process.argv[socketAt + 1];
  if (!agent || !Number.isSafeInteger(generation) || !["raw", "http-headers"].includes(format) || (socket !== undefined && !isAbsolute(socket))) process.exitCode = 2;
  else requestAttachmentCredential(agent, generation, socket).then((value) => process.stdout.write(format === "http-headers" ? JSON.stringify({ Authorization: `Bearer ${value}` }) : value)).catch(() => { process.exitCode = 1; });
} else if (process.argv[2] === "hook") {
  void runHarnessHook(process.argv.slice(3));
} else if (process.argv[2] === "cli") {
  void runConnectCommand(process.argv.slice(3)).then((code) => { process.exitCode = code; });
} else if (process.argv[2] === "owner") {
  // The app's enclavis-connect runs here, and its lifecycle commands go to this same connectd.
  if (isSea()) process.env.ENCLAVIS_CONNECT_SIDECAR ??= process.execPath;
  void runOwnerCommand(process.argv.slice(3));
} else if (process.argv[2] === "run") {
  void runAgentCommand(process.argv.slice(3));
} else {

void runDaemon({
  args: process.argv.slice(2),
  runLifecycle: runLifecycleCommand,
  start: composeProductionHost,
  isRetainedStartupCleanup: isProductionStartupCleanupError,
  // Each report is bounded, so a failing start cannot grow the error log without limit.
  report: (message, error) => { console.error(message, error === undefined ? "" : (error.stack ?? error.message).slice(0, 2048)); },
  ready: (message) => { markServing(); console.log(message); },
  setExitCode: (code) => { process.exitCode = code; },
  wait: async (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  signals: process,
  createStop: (host) => createDaemonStopController({
    close: () => host.close(),
    stopped: (stoppedSignal) => { console.log(`connectd stopped signal=${stoppedSignal}`); },
    exit: (code) => { stopProbes(); endOwnProcessGroup(); process.exit(code); },
  }),
}).catch((error: Error) => {
  console.error("connectd failed to start", error);
  process.exitCode = 1;
});
}
};
