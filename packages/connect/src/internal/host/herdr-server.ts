/* The Herdr server: whether it runs, and starting it or the visible client. */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { realpath } from "node:fs/promises";
import { COMMAND_TIMEOUT_MS, commandEnvironment, configuredIsolatedHerdrPath, execFileAsync, isRecord, launchEnvironment, runHerdrApi, text } from "./herdr-command.js";

const MINIMUM_ENDPOINT_GENERATION = 1;
export const SERVER_START_TIMEOUT_MS = 5_000;

const startIsolatedServer = (binaryPath: string, environment: Readonly<Record<string, string>>): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn(binaryPath, ["server"], {
    cwd: homedir(),
    env: commandEnvironment(environment),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  child.once("spawn", resolve);
  child.once("error", reject);
});

export type ServerState = "running" | "absent" | "stale" | "incompatible" | "unknown";
export const serverState = async (binaryPath: string, expectedVersion: string, timeout: number = COMMAND_TIMEOUT_MS, environment: Readonly<Record<string, string>> = {}): Promise<ServerState> => {
  try {
    const status = await execFileAsync(binaryPath, ["status", "server", "--json"], { cwd: homedir(), env: commandEnvironment(environment), timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    const parsed = JSON.parse(status.stdout) as unknown;
    if (isRecord(parsed) && parsed.running === true) {
      const capabilities = isRecord(parsed.capabilities) ? parsed.capabilities : undefined;
      const generation = capabilities?.endpoint_protocol_generation;
      if (!text(parsed.version) || typeof parsed.server_binary_stale !== "boolean") return "unknown";
      if (parsed.server_binary_stale || parsed.version !== expectedVersion) return "stale";
      const capable = Number.isSafeInteger(generation) && Number(generation) >= MINIMUM_ENDPOINT_GENERATION && capabilities?.health_check === true && capabilities?.live_handoff === true && capabilities?.surface_interest === true;
      return parsed.compatible === true && parsed.endpoint_compatible === true && capable ? "running" : "incompatible";
    }
    if (isRecord(parsed) && parsed.running === false) return "absent";
    return "unknown";
  } catch {
    return "unknown";
  }
};

export type ServerReadiness = "already_running" | "started" | "incompatible" | "unknown";
export const ensureServer = async (binaryPath: string, expectedVersion: string, environment: Readonly<Record<string, string>>): Promise<ServerReadiness> => {
  const state = await serverState(binaryPath, expectedVersion, COMMAND_TIMEOUT_MS, environment);
  if (state === "running") return "already_running";
  if (state === "incompatible") return "incompatible";
  if (state === "unknown") return "unknown";
  if (state === "stale") {
    const configured = configuredIsolatedHerdrPath();
    const socket = process.env.HERDR_SOCKET_PATH;
    if (launchEnvironment() !== "isolated" || configured === undefined || socket === undefined || !isAbsolute(socket)) return "incompatible";
    try {
      if (await realpath(configured) !== binaryPath) return "incompatible";
    } catch { return "unknown"; }
    try { await runHerdrApi("server.stop", {}); } catch { /* A successful stop may close the socket before replying. */ }
    const stopDeadline = Date.now() + SERVER_START_TIMEOUT_MS;
    while (Date.now() < stopDeadline && await serverState(binaryPath, expectedVersion, 500, environment) !== "absent") await new Promise((resolve) => setTimeout(resolve, 100));
    if (await serverState(binaryPath, expectedVersion, 500, environment) !== "absent") return "unknown";
  }
  try { await startIsolatedServer(binaryPath, environment); } catch { return "unknown"; }
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await serverState(binaryPath, expectedVersion, 500, environment) === "running") return "started";
  }
  return "unknown";
};

/** A fresh Terminal instance carries the Herdr environment. It skips window
 *  restore, so it does not reopen every window an earlier instance had. */
export const launchVisibleHerdr = async (binaryPath: string, additional: Readonly<Record<string, string>>): Promise<boolean> => {
  try {
    const environment = commandEnvironment(additional);
    const args = ["-n", "-b", "com.apple.Terminal", ...Object.entries(environment).flatMap(([key, value]) => value === undefined ? [] : ["--env", `${key}=${value}`]), binaryPath, "--args", "-ApplePersistenceIgnoreState", "YES"];
    await execFileAsync("/usr/bin/open", args, { cwd: homedir(), env: environment, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
};
