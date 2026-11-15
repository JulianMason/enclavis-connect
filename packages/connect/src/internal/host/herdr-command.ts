/* How Connect runs the Herdr binary and its socket API, and which launch environment it is in. */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";

export const execFileAsync = promisify(execFile);
const PRODUCTION_LAUNCH_AGENT_LABEL = "com.enclavis.connect.connectd";
const TEST_LAUNCH_AGENT_LABEL = /^com\.enclavis\.connect\.test\.[a-z0-9-]+$/;
export const COMMAND_TIMEOUT_MS = 30_000;
export const SYSTEM_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
const HERDR_API_RESPONSE_LIMIT = 256 * 1024;

export type JsonRecord = Record<string, unknown>;
export const isRecord = (value: unknown): value is JsonRecord => value !== null && typeof value === "object" && !Array.isArray(value);
export const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
export const responseResult = (value: unknown): JsonRecord | undefined => isRecord(value) && isRecord(value.result) ? value.result : undefined;
export const responseErrorCode = (value: unknown): string | undefined => isRecord(value) && isRecord(value.error) && text(value.error.code) ? value.error.code : undefined;
export const responseError = (value: unknown): string | undefined => isRecord(value) && isRecord(value.error) && text(value.error.message) ? value.error.message : undefined;
export const commandErrorCode = (error: unknown): string | undefined => {
  if (!(error instanceof HerdrCommandError)) return undefined;
  for (const source of [error.stdout, error.stderr]) {
    try { const code = responseErrorCode(JSON.parse(source) as unknown); if (code !== undefined) return code; }
    catch { /* Herdr may include a non-JSON diagnostic on the other stream. */ }
  }
  return undefined;
};

const isolatedHerdrHome = (): string | undefined => {
  const label = process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL;
  const candidate = process.env.ENCLAVIS_CONNECT_TEST_HERDR_HOME;
  return label !== undefined && TEST_LAUNCH_AGENT_LABEL.test(label) && candidate !== undefined && isAbsolute(candidate) ? candidate : undefined;
};

export class HerdrCommandError extends Error {
  constructor(readonly stdout: string, readonly stderr: string, readonly exitCode: number | undefined, message: string) { super(message); }
}

export const commandEnvironment = (additional: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = {
    HOME: isolatedHerdrHome() ?? homedir(),
    PATH: SYSTEM_PATH,
    LANG: "en_US.UTF-8",
  };
  // OpenCode's explicit config path is part of the certified attachment leaf,
  // not a credential. Preserve it across the Herdr server boundary so native
  // launch resolves the same profile that direct launch and repair verified.
  for (const key of ["HERDR_SOCKET_PATH", "HERDR_CONFIG_PATH", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"]) {
    const value = process.env[key];
    if (value) environment[key] = value;
  }
  return { ...environment, ...additional };
};
export const runHerdr = async (binaryPath: string, args: readonly string[], environment: Readonly<Record<string, string>> = {}, timeout = COMMAND_TIMEOUT_MS): Promise<unknown> => {
  try {
    const { stdout } = await execFileAsync(binaryPath, [...args], { cwd: homedir(), env: commandEnvironment(environment), timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
    return JSON.parse(stdout);
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number; message?: string };
    throw new HerdrCommandError(typeof failure.stdout === "string" ? failure.stdout : "", typeof failure.stderr === "string" ? failure.stderr : "", typeof failure.code === "number" ? failure.code : undefined, failure.message ?? "Herdr command failed");
  }
};

export const herdrSocketPath = (): string => process.env.HERDR_SOCKET_PATH ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "herdr", "herdr.sock");
export const runHerdrApi = (method: string, params: Readonly<Record<string, unknown>>, timeout = COMMAND_TIMEOUT_MS): Promise<unknown> => new Promise((resolvePromise, rejectPromise) => {
  const id = `connect:${randomUUID()}`;
  const socket = createConnection({ path: herdrSocketPath() });
  let settled = false;
  let response = "";
  const finish = (error?: Error, value?: unknown): void => {
    if (settled) return;
    settled = true;
    socket.destroy();
    error === undefined ? resolvePromise(value) : rejectPromise(error);
  };
  socket.setTimeout(timeout, () => finish(new Error("Herdr API request timed out")));
  socket.on("error", () => finish(new Error("Herdr API request failed")));
  socket.on("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
  socket.on("data", (chunk: Buffer) => {
    response += chunk.toString("utf8");
    if (Buffer.byteLength(response) > HERDR_API_RESPONSE_LIMIT) { finish(new Error("Herdr API response exceeded limit")); return; }
    const newline = response.indexOf("\n");
    if (newline < 0) return;
    try {
      const parsed: unknown = JSON.parse(response.slice(0, newline));
      if (!isRecord(parsed) || parsed.id !== id || parsed.error !== undefined) throw new Error();
      finish(undefined, parsed);
    } catch { finish(new Error("Herdr API returned an invalid response")); }
  });
});

export const expectedCanonicalPath = (path: string): string => {
  const absolute = resolve(path);
  if (process.platform !== "darwin") return absolute;
  return absolute === "/var" || absolute.startsWith("/var/") || absolute === "/tmp" || absolute.startsWith("/tmp/") ? `/private${absolute}` : absolute;
};
export const hasExpectedCanonicalPath = async (path: string): Promise<boolean> => await realpath(path) === expectedCanonicalPath(path);

export const launchEnvironment = (): "production" | "isolated" | "invalid" => {
  const label = process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL;
  if (label === undefined || label === PRODUCTION_LAUNCH_AGENT_LABEL) return "production";
  return TEST_LAUNCH_AGENT_LABEL.test(label) ? "isolated" : "invalid";
};
export const configuredIsolatedHerdrPath = (): string | undefined => {
  const candidate = process.env.ENCLAVIS_CONNECT_TEST_HERDR_PATH;
  return launchEnvironment() === "isolated" && candidate !== undefined && isAbsolute(candidate) ? candidate : undefined;
};
