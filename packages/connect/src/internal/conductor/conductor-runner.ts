import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

/*
 * The program runner: a child process of connectd that only runs bounded
 * programs. It starts with no environment, no open files and no sockets
 * beyond its message pipe to connectd. It checks the runtime bytes itself
 * before it loads them. Every host callback crosses the pipe as a plain
 * message, and an approval continuation comes back as a value like any other
 * answer. Its own heap cap means a program that uses too much memory ends
 * this process, never connectd.
 */
type Runtime = typeof import("@enclavis/connect-sdk/conductor");
type Message =
  | { readonly kind: "start"; readonly directory: string; readonly sha256: string }
  | { readonly kind: "run"; readonly run: number; readonly request: Parameters<Runtime["runConductor"]>[0]; readonly operations: readonly string[] }
  | { readonly kind: "answer"; readonly call: number; readonly value?: unknown; readonly error?: { readonly name: string; readonly message: string } };

const loadVerified = (directory: string, sha256: string): Runtime => {
  const root = realpathSync(resolve(directory));
  if (!lstatSync(root).isDirectory()) throw new Error("Conductor runtime directory is not a directory");
  const expected = join(root, "conductor-runtime.cjs");
  if (!existsSync(expected) || !lstatSync(expected).isFile()) throw new Error("Conductor runtime asset is missing or not a regular file");
  if (realpathSync(expected) !== expected || dirname(expected) !== root) throw new Error("Conductor runtime asset escapes its runtime directory");
  if (createHash("sha256").update(readFileSync(expected)).digest("hex") !== sha256) throw new Error("Conductor runtime asset digest does not match its embedded manifest");
  const loaded = createRequire(expected)(expected) as Partial<Runtime>;
  if (typeof loaded.runConductor !== "function") throw new Error("Conductor runtime asset does not expose runConductor");
  return loaded as Runtime;
};

export const serveConductorRunner = (): void => {
  const send = (message: unknown): void => { process.send?.(message); };
  // connectd gone means nobody can answer a callback or read a result, so the runner ends with it.
  process.on("disconnect", () => process.exit(0));
  // connectd reads the first line of stderr when the runner stops, so a failure is one plain line, not a bundled source dump.
  process.on("uncaughtException", (error) => { process.stderr.write(`conductor runner failed: ${error.message.slice(0, 512)}\n`); process.exit(1); });
  let runtime: Runtime | undefined;
  const waiting = new Map<number, { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void }>();
  let calls = 0;
  process.on("message", (message: Message) => {
    if (message.kind === "start") { runtime = loadVerified(message.directory, message.sha256); return; }
    if (message.kind === "answer") {
      const call = waiting.get(message.call);
      waiting.delete(message.call);
      if (message.error === undefined) call?.resolve(message.value);
      else call?.reject(Object.assign(new Error(message.error.message), { name: message.error.name }));
      return;
    }
    const host = Object.fromEntries(message.operations.map((operation) => [operation, (input: unknown) => new Promise((resolve, reject) => {
      const call = ++calls;
      waiting.set(call, { resolve, reject });
      send({ kind: "call", run: message.run, call, operation, input });
    })]));
    runtime!.runConductor(message.request, host).then(
      (result) => send({ kind: "result", run: message.run, result }),
      (error: unknown) => send({ kind: "result", run: message.run, result: { status: "failed", message: (error instanceof Error ? error.message : String(error)).slice(0, 1_024) } }));
  });
};
