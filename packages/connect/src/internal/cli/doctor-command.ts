import { request } from "node:http";
import { controlSocketPath } from "../control/control-client.js";
import { invokePackagedLifecycle } from "../host/sidecar-client.js";

interface Health { readonly status: "running"; readonly startedAt: string; readonly version: string; readonly processId: number; readonly environment?: readonly { readonly name: string; readonly used: boolean }[] }

export const readHealth = (socketPath: string): Promise<Health | undefined> => new Promise((resolve) => {
  const req = request({ socketPath, path: "/v1/health", method: "GET", timeout: 3_000 }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => { body += chunk; if (body.length > 4096) req.destroy(); });
    res.on("end", () => {
      try { const value = JSON.parse(body) as Partial<Health>; resolve(res.statusCode === 200 && value.status === "running" && typeof value.startedAt === "string" && typeof value.version === "string" && typeof value.processId === "number" ? value as Health : undefined); }
      catch { resolve(undefined); }
    });
  });
  req.on("timeout", () => { req.destroy(); });
  req.on("error", () => { resolve(undefined); });
  req.end();
});

/** Asks the daemon's lifecycle module, which owns start at login, without changing anything. */
const readStartAtLogin = async (): Promise<{ readonly installed: boolean; readonly loaded: boolean } | undefined> => {
  try {
    const status = JSON.parse(await invokePackagedLifecycle(["status"])) as { installed?: unknown; running?: unknown };
    return typeof status.installed === "boolean" && typeof status.running === "boolean" ? { installed: status.installed, loaded: status.running } : undefined;
  } catch { return undefined; }
};

const since = (startedAt: string): string => {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 60_000));
  const span = minutes < 1 ? "less than a minute" : minutes < 120 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : minutes < 2880 ? `${Math.floor(minutes / 60)} hours` : `${Math.floor(minutes / 1440)} days`;
  return `${new Date(startedAt).toLocaleString()} (${span} ago)`;
};

/** Answers whether Connect runs, since when, which version, and whether it starts at login. */
export const runDoctorCommand = async (args: readonly string[]): Promise<number> => {
  if (args.some((arg) => arg !== "--json")) { console.error("Usage: enclavis-connect doctor [--json]"); return 2; }
  const health = await readHealth(controlSocketPath());
  const startAtLogin = await readStartAtLogin();
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ schema: "ConnectDoctorV1", running: health !== undefined, ...(health === undefined ? {} : { startedAt: health.startedAt, version: health.version, processId: health.processId, setByEnvironment: health.environment ?? [] }), ...(startAtLogin === undefined ? {} : { startAtLogin }) }, null, 2)}\n`);
    return health === undefined ? 1 : 0;
  }
  const lines = health === undefined
    ? ["Connect is not running."]
    : ["Connect is running.", `Running since ${since(health.startedAt)}.`, `Version ${health.version}.`, ...(health.environment ?? []).map((item) => item.used ? `Set by environment: ${item.name}.` : `Set by environment but not in use: ${item.name}. A setting saved in Connect wins.`)];
  const { installed, loaded } = startAtLogin ?? { installed: false, loaded: false };
  lines.push(startAtLogin === undefined ? "Connect could not check whether it starts at login."
    : installed && loaded ? "Start at login is installed. Connect starts when you log in and restarts if it stops unexpectedly."
    : installed ? "Start at login is installed but not active. It takes effect at your next login."
    : loaded ? "Connect is registered with the system for this session only. It will not start at your next login."
    : "Start at login is not installed. Run enclavis-connect install to start Connect when you log in.");
  process.stdout.write(`${lines.join("\n")}\n`);
  return health === undefined ? 1 : 0;
};
