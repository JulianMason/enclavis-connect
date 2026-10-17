#!/usr/bin/env node
// The daemon is imported only once this handler is installed, so failing to resolve, link, parse or evaluate it is caught too: Node's
// default report quotes the whole bundled source line, tens of kilobytes on every respawn.
let serving = false;
const fail = (error: Error): void => {
  process.stderr.write(`connectd ${serving ? "failed" : "did not start"}: ${(error instanceof Error ? error.stack ?? error.message : String(error)).slice(0, 2048)}\n`);
  // A daemon that has not served yet fails the same way on every respawn: a successful exit keeps launchd's crash-only KeepAlive from looping.
  process.exit(serving || process.argv[2] !== undefined ? 1 : 0);
};
process.on("uncaughtException", fail);
import("./main.js").then((daemon) => daemon.startDaemon(() => { serving = true; })).catch(fail);
