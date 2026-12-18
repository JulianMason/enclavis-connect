#!/usr/bin/env node
import { runMain } from "node:module";
import { spawn } from "node:child_process";
// The daemon is imported only once this handler is installed, so failing to resolve, link, parse or evaluate it is caught too: Node's
// default report quotes the whole bundled source line, tens of kilobytes on every respawn.
let serving = false;
const fail = (error: Error): void => {
  process.stderr.write(`connectd ${serving ? "failed" : "did not start"}: ${(error instanceof Error ? error.stack ?? error.message : String(error)).slice(0, 2048)}\n`);
  // A daemon that has not served yet fails the same way on every respawn: a successful exit keeps launchd's crash-only KeepAlive from looping.
  process.exit(serving || process.argv[2] !== undefined ? 1 : 0);
};
// The packaged connectd is the Node runtime a node kind Package was admitted for, so it runs that entry point as `node entry` would.
if (process.argv[2] === "node-package") {
  process.argv.splice(1, 2);
  runMain(process.argv[1]);
} else if (process.argv[2] === "schedule-wake") {
  // This detached group belongs to one turn. Install the death watch before asking for
  // the launch. A killed daemon closes IPC even if it died before seeing our pid.
  if (!process.send || process.platform === "win32") process.exit(1);
  const end = (): void => { process.kill(-process.pid, "SIGKILL"); };
  process.once("disconnect", end);
  process.once("uncaughtException", end);
  process.once("message", message => {
    const { file, args, env } = message as { file: string; args: string[]; env: NodeJS.ProcessEnv };
    const turn = spawn(file, args, { env, stdio: "inherit" });
    turn.once("error", end);
    turn.once("spawn", () => process.send!({ pid: turn.pid }));
    // Send the actual exit receipt before ending any remaining members of this group.
    turn.once("exit", code => process.send!({ code }, end));
  });
  process.send("ready");
} else if (process.argv[2] === "code-runner") {
  // The daemon starts this mode under Node's permission model and sends the checked code runner over the channel (conductor-runtime-loader.ts).
  process.once("message", (source) => { new Function(String(source))(); });
} else {
  // The service's stderr is its error log, so each line there starts with the UTC time it was written.
  if (process.argv[2] === undefined) {
    const write = process.stderr.write.bind(process.stderr);
    let lineStart = true;
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
      if (text === "") return write(chunk, ...rest);
      const stamp = new Date().toISOString();
      const stamped = `${lineStart ? `${stamp} ` : ""}${text.replace(/\n(?=[^])/g, `\n${stamp} `)}`;
      lineStart = text.endsWith("\n");
      return write(stamped, ...rest);
    }) as typeof process.stderr.write;
  }
  process.on("uncaughtException", fail);
  // A command whose reader stops early, as `enclavis-connect status | head` does, has nobody left to tell, so it ends quietly.
  if (process.argv[2] !== undefined) for (const stream of [process.stdout, process.stderr]) stream.on("error", (error: NodeJS.ErrnoException) => error.code === "EPIPE" ? process.exit(0) : fail(error));
  import("./main.js").then((daemon) => daemon.startDaemon(() => { serving = true; })).catch(fail);
}
