/*
 * Connect's own OpenCode server, for the phone remote. It listens on loopback only, behind a fresh
 * password, and runs only while a phone uses it: it starts on the first request and stops after
 * ten idle minutes or when the switch goes off. Its process is written down in the data folder, so
 * a Connect that crashed stops it on the next start.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { atLeast, ask, onPath, probeEnvironment, versionOf } from "./adapters/agent-binary.js";
import { provedFrom } from "./adapters/opencode.js";
import { windowsProcess } from "../lifecycle/windows-host.js";
import { sendOutbound } from "../upstream/http-request.js";

const idleMs = 10 * 60_000;
const startWithinMs = 20_000;
const stopWithinMs = 5_000;
const run = promisify(execFile);

interface Recorded { readonly pid: number; readonly started: string; readonly args: string; readonly port?: number }

/** How the system shows a process now: when it started and its whole command line. Undefined when it is gone or the system cannot tell. */
export const seen = async (pid: number): Promise<{ readonly started: string; readonly args: string } | undefined> => {
  if (process.platform === "win32") return windowsProcess(pid);
  const column = async (name: string): Promise<string> => (await run("/bin/ps", ["-o", `${name}=`, "-p", String(pid)], { timeout: 5_000, encoding: "utf8" })).stdout.trim();
  try { const started = await column("lstart"); const args = await column("args"); return started === "" || args === "" ? undefined : { started, args }; } catch { return undefined; }
};

/** Stops the server a crashed Connect left, only while that pid is still the same process: same start time, same command line. Then forgets it. */
export const stopLeftOver = async (file: string): Promise<void> => {
  let recorded: Recorded;
  try { recorded = JSON.parse(await readFile(file, "utf8")) as Recorded; } catch { return; }
  const same = async (): Promise<boolean> => { const now = Number.isInteger(recorded.pid) && recorded.pid > 0 ? await seen(recorded.pid) : undefined; return now !== undefined && now.started === recorded.started && now.args === recorded.args; };
  if (await same()) {
    try { process.kill(recorded.pid, "SIGTERM"); } catch { /* it ended on its own */ }
    for (const deadline = Date.now() + stopWithinMs; Date.now() < deadline && await same();) await new Promise((resolve) => setTimeout(resolve, 100));
    if (await same()) try { process.kill(recorded.pid, "SIGKILL"); } catch { /* it ended on its own */ }
  }
  await rm(file, { force: true });
};

/** Signals a child that leads its own process group (started detached) with all it started, such as Codex's plugin fetch; any other child alone. */
const signal = (child: ChildProcess, name: NodeJS.Signals): void => {
  if (process.platform !== "win32" && child.pid !== undefined) try { process.kill(-child.pid, name); return; } catch { /* not a group leader */ }
  child.kill(name);
};

/** Ends our own server: SIGTERM, then SIGKILL if it is still there after five seconds, since a busy OpenCode can miss SIGTERM. */
export const end = (child: ChildProcess): Promise<void> => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
  const timer = setTimeout(() => signal(child, "SIGKILL"), stopWithinMs);
  child.once("exit", () => { clearTimeout(timer); resolve(); });
  signal(child, "SIGTERM");
});

/** The server's origin, its login, and OpenCode's major version, which names the API it speaks. */
export interface OpenCodeServer { readonly origin: string; readonly authorization: string; readonly major: number }

export interface OpenCodeServe {
  /** The running server, started when needed, held until release. Undefined when OpenCode is missing, older than the floor or will not start. */
  hold(): Promise<{ readonly server: OpenCodeServer; readonly release: () => void } | undefined>;
  /** Stops the server; done once its process has ended. */
  stop(): Promise<void>;
}

const inRange = (text: string | undefined): boolean => { const version = versionOf(text ?? ""); return version !== undefined && atLeast(version, provedFrom); };

/** Says in the log why Connect's OpenCode server is not there. */
const unavailable = (reason: string, detail?: string): undefined => { console.error(JSON.stringify({ event: "opencode_serve_unavailable", reason, ...(detail === undefined ? {} : { detail }) })); return undefined; };

const start = async (file: string): Promise<{ readonly server: OpenCodeServer; readonly child: ChildProcess } | undefined> => {
  await stopLeftOver(file);
  const binary = onPath("opencode", process.env.PATH ?? "");
  if (binary === undefined) return unavailable("not_found");
  const version = await ask(binary, ["--version"], 10_000, probeEnvironment());
  if (!inRange(version)) return unavailable("version_out_of_range");
  const parsed = versionOf(version ?? "")!;
  const major = parsed[0];
  const password = randomBytes(32).toString("base64url");
  const environment = probeEnvironment();
  // The owner's own OpenCode switches, such as OPENCODE_DISABLE_CLAUDE_CODE, apply here too. Without them a
  // session continued from the phone sees other skills than it started with, and OpenCode adds a notice turn.
  for (const [name, value] of Object.entries(process.env)) if (name.startsWith("OPENCODE_DISABLE_") && value !== undefined) environment[name] = value;
  // OpenCode 2.5.1 can re-encode even in-bounds PNGs above 384 KiB base64 as JPEG.
  // Keep originals on the phone server only. Leave the owner's config and other launches alone.
  if (major === 2 && atLeast(parsed, [2, 5, 1])) {
    // The default 2000px edge rejects full-size iPhone screenshots in either orientation.
    environment.OPENCODE_CONFIG_CONTENT = JSON.stringify({ media: { image: { auto_resize: false, max_width: 3000, max_height: 3000 } } });
  }
  // OpenCode installs its plugin package into its config folder on first use, with npm inside its own
  // process. npm's audit of that install holds OpenCode's one thread for minutes on a cold npm cache,
  // and the server answers nothing until it ends. OpenCode never reads the audit, so skip it.
  const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd: homedir(), stdio: ["ignore", "pipe", "ignore"], env: { ...environment, PATH: [dirname(binary), environment.PATH].join(delimiter), OPENCODE_SERVER_PASSWORD: password, npm_config_audit: "false" } });
  const pid = child.pid;
  const identity = pid === undefined ? undefined : await seen(pid);
  const record = async (port?: number): Promise<void> => { if (pid !== undefined && identity !== undefined) await writeFile(file, JSON.stringify({ pid, ...identity, ...(port === undefined ? {} : { port }) } satisfies Recorded), { mode: 0o600 }); };
  await record();
  child.once("exit", () => void readFile(file, "utf8").then((text) => (JSON.parse(text) as Recorded).pid === pid ? rm(file, { force: true }) : undefined).catch(() => undefined));
  let ended = false;
  const origin = await new Promise<string | undefined>((resolve) => {
    let printed = "";
    const timer = setTimeout(() => resolve(undefined), startWithinMs);
    child.stdout!.on("data", (chunk: Buffer) => {
      printed = (printed + chunk.toString("utf8")).slice(-4096);
      const found = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(printed)?.[1];
      if (found !== undefined) { clearTimeout(timer); resolve(found); }
    });
    child.once("exit", () => { ended = true; clearTimeout(timer); resolve(undefined); });
  });
  const server = { origin: origin ?? "", authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, major };
  let detail: string | undefined;
  // The core client, not fetch: the packaged daemon runs --jitless, where fetch has no WebAssembly to parse with.
  // OpenCode 2.x answers its health and version at /api/info, and its web app at any other path.
  const health = origin === undefined ? undefined : await sendOutbound({ url: `${origin}${major >= 2 ? "/api/info" : "/global/health"}`, method: "GET", headers: { authorization: server.authorization }, timeoutMs: 5_000, maximumBytes: 64 * 1024, proxy: "direct", quiet: true })
    .then((answer) => { detail = `status ${answer.status}`; return JSON.parse(answer.body) as { healthy?: unknown; version?: unknown }; })
    .catch((error: unknown) => { detail ??= String((error as { code?: unknown }).code ?? (error as Error).name); return undefined; });
  if (origin === undefined || (major < 2 && health?.healthy !== true) || !inRange(String(health?.version))) { void end(child); return unavailable(origin !== undefined ? "unhealthy" : ended ? "stopped_while_starting" : "slow_to_start", health === undefined ? detail : `version ${String(health.version)}`); }
  await record(Number(new URL(origin).port));
  return { server, child };
};

/** The server for this Connect. A server a crashed Connect left behind stops now, before any new one starts. */
export const createOpenCodeServe = (dataDirectory: string): OpenCodeServe => {
  const file = join(dataDirectory, "opencode-serve.json");
  const swept = stopLeftOver(file);
  let running: ReturnType<typeof start> | undefined;
  let holders = 0;
  let idle: NodeJS.Timeout | undefined;
  // Every server still ending, so Connect's own close waits for one the switch began to stop.
  let ending: Promise<unknown> = Promise.resolve();
  const stop = async (): Promise<void> => {
    clearTimeout(idle);
    const was = running;
    running = undefined;
    ending = Promise.all([ending, was?.then((held) => held === undefined ? undefined : end(held.child)).catch(() => undefined)]);
    await ending;
  };
  return {
    hold: async () => {
      running ??= swept.then(() => start(file)).then((held) => { held?.child.once("exit", () => { if (running === started) running = undefined; }); return held; });
      const started = running;
      const held = await started;
      if (held === undefined) { if (running === started) running = undefined; return undefined; }
      holders += 1;
      clearTimeout(idle);
      let released = false;
      return { server: held.server, release: () => { if (released) return; released = true; holders -= 1; if (holders === 0) { idle = setTimeout(stop, idleMs); idle.unref(); } } };
    },
    stop,
  };
};
