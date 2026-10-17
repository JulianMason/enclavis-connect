// Imported first, so a failure while modules load is caught too: Node's default report quotes the whole bundled
// source line, tens of kilobytes on every respawn.
let serving = false;
export const markServing = (): void => { serving = true; };
process.on("uncaughtException", (error) => {
  process.stderr.write(`connectd ${serving ? "failed" : "did not start"}: ${(error instanceof Error ? error.stack ?? error.message : String(error)).slice(0, 2048)}\n`);
  // A daemon that has not served yet fails the same way on every respawn: a successful exit keeps launchd's crash-only KeepAlive from looping.
  process.exit(serving || process.argv[2] !== undefined ? 1 : 0);
});
