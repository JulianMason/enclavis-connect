import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentInstallationV1 } from "../agent-adapter.js";
import { ask, probeEnvironment } from "./agent-binary.js";

/**
 * OpenCode 2 runs one background service for every window, and it outlives the
 * window. When the setup of Connect's plugin fails there, OpenCode keeps the
 * plugin off for as long as that service runs and the plugin file is the same,
 * and every chat through Connect fails. OpenCode 2.5 loads a plugin file it
 * could not read again by itself once its folder changes. Connect reads two
 * things OpenCode keeps on this Mac to see that: the service's own record of
 * the copy that runs now, and the end of OpenCode's log. Nothing read here
 * leaves this Mac, and no log text is kept.
 */
const folder = (variable: "XDG_DATA_HOME" | "XDG_STATE_HOME", fallback: string): string => join(process.env[variable] || join(homedir(), fallback), "opencode");
const logPath = (): string => join(folder("XDG_DATA_HOME", ".local/share"), "log", "opencode.log");
const servicePath = (): string => join(folder("XDG_STATE_HOME", ".local/state"), "service.json");
// ponytail: only the last part of the log is read, so a failure older than about 4000 log lines is not seen.
const tailBytes = 1024 * 1024;

/** OpenCode's own folders, as Connect itself sees them, so its service commands reach the copy this Connect set up. */
export const openCodeServiceEnvironment = (): NodeJS.ProcessEnv => ({
  ...probeEnvironment(),
  ...Object.fromEntries((["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const).flatMap((name) => process.env[name] ? [[name, process.env[name]]] : [])),
});

const alive = (pid: unknown): boolean => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/** When the background service that runs now started, or undefined when none runs. */
const serviceStartedMs = (): number | undefined => {
  try {
    const path = servicePath();
    return alive((JSON.parse(readFileSync(path, "utf8")) as { readonly pid?: unknown }).pid) ? statSync(path).mtimeMs : undefined;
  } catch { return undefined; }
};

const tail = (path: string): string => {
  const descriptor = openSync(path, "r");
  try {
    const size = fstatSync(descriptor).size;
    const length = Math.min(size, tailBytes);
    const buffer = Buffer.alloc(length);
    readSync(descriptor, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally { closeSync(descriptor); }
};

/**
 * When OpenCode last logged, after `sinceMs`, that Connect's plugin failed to load or was turned off, unless it
 * logged later that it loads the plugin again. OpenCode keeps a plugin whose setup failed off in that project until
 * the service starts again, and logs no new load for it.
 */
// ponytail: the log does not say which project a failure or a load was in, so a load in another project also ends
// the signal. A call from OpenCode that works after the failure ends it too (running-harness.ts).
export const pluginTurnedOffAt = (log: string, sinceMs: number): number | undefined => {
  let last: number | undefined;
  for (const line of log.split("\n")) {
    if (!line.includes("enclavis-connect")) continue;
    const off = /\b(?:msg|message)="(?:failed to load plugin|failed to restore plugin|[^"]*deactivat)/.test(line);
    if (!off && !/\b(?:msg|message)="loading plugin"/.test(line)) continue;
    const at = Date.parse(/\btimestamp=(\S+)/.exec(line)?.[1] ?? "");
    if (Number.isFinite(at) && at >= sinceMs) last = off ? at : undefined;
  }
  return last;
};

let read: { readonly key: string; readonly offAt: number | undefined } | undefined;

/** Why OpenCode's background service stopped using Connect and when it last said so, or undefined when it did not. */
export const openCodeServiceFailure = async (installation: AgentInstallationV1): Promise<{ readonly cause: string; readonly atMs: number } | undefined> => {
  const startedMs = serviceStartedMs();
  if (startedMs === undefined) return undefined;
  let offAt: number | undefined;
  try {
    const path = logPath();
    const { size, mtimeMs } = statSync(path);
    const key = `${path}:${String(size)}:${String(mtimeMs)}:${String(startedMs)}`;
    if (read?.key !== key) read = { key, offAt: pluginTurnedOffAt(tail(path), startedMs) };
    offAt = read.offAt;
  } catch { return undefined; }
  return offAt === undefined ? undefined : { cause: `${installation.displayName}'s background service turned off Connect's plugin. Chats through Connect fail until that service starts again.`, atMs: offAt };
};

/**
 * Stops OpenCode 2's background service when one runs, with OpenCode's own command. The next OpenCode window
 * loads Connect's plugin again, through a new service or on its own. OpenCode 1 has no such service.
 */
export const stopOpenCodeService = async (installation: AgentInstallationV1): Promise<boolean> => {
  const environment = openCodeServiceEnvironment();
  const status = async (): Promise<string | undefined> => (await ask(installation.binaryPath, ["service", "status"], 15_000, environment))?.trim();
  if (!/^https?:\/\//.test(await status() ?? "")) return false;
  await ask(installation.binaryPath, ["service", "stop"], 30_000, environment);
  return await status() === "stopped";
};
