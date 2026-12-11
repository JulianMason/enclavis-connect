/*
 * Connect's own OpenCode server, for the phone remote. It listens on loopback only, behind a fresh
 * password, and runs only while a phone uses it: it starts on the first request and stops after
 * ten idle minutes or when the switch goes off.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname } from "node:path";
import { atLeast, ask, onPath, probeEnvironment, versionOf } from "./adapters/agent-binary.js";
import { provedBelow, provedFrom } from "./adapters/opencode.js";

const idleMs = 10 * 60_000;
const startWithinMs = 20_000;

export interface OpenCodeServer { readonly origin: string; readonly authorization: string }

export interface OpenCodeServe {
  /** The running server, started when needed, held until release. Undefined when OpenCode is missing, out of range or will not start. */
  hold(): Promise<{ readonly server: OpenCodeServer; readonly release: () => void } | undefined>;
  stop(): void;
}

const inRange = (text: string | undefined): boolean => { const version = versionOf(text ?? ""); return version !== undefined && atLeast(version, provedFrom) && !atLeast(version, provedBelow); };

const start = async (): Promise<{ readonly server: OpenCodeServer; readonly child: ChildProcess } | undefined> => {
  const binary = onPath("opencode", process.env.PATH ?? "");
  if (binary === undefined || !inRange(await ask(binary, ["--version"], 10_000, probeEnvironment()))) return undefined;
  const password = randomBytes(32).toString("base64url");
  const environment = probeEnvironment();
  const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd: homedir(), stdio: ["ignore", "pipe", "ignore"], env: { ...environment, PATH: [dirname(binary), environment.PATH].join(delimiter), OPENCODE_SERVER_PASSWORD: password } });
  const origin = await new Promise<string | undefined>((resolve) => {
    let printed = "";
    const timer = setTimeout(() => resolve(undefined), startWithinMs);
    child.stdout!.on("data", (chunk: Buffer) => {
      printed = (printed + chunk.toString("utf8")).slice(-4096);
      const found = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(printed)?.[1];
      if (found !== undefined) { clearTimeout(timer); resolve(found); }
    });
    child.once("exit", () => { clearTimeout(timer); resolve(undefined); });
  });
  const server = { origin: origin ?? "", authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
  const health = origin === undefined ? undefined : await fetch(`${origin}/global/health`, { headers: { authorization: server.authorization } }).then((answer) => answer.json() as Promise<{ healthy?: unknown; version?: unknown }>).catch(() => undefined);
  if (health?.healthy !== true || !inRange(String(health.version))) { child.kill(); return undefined; }
  return { server, child };
};

export const createOpenCodeServe = (): OpenCodeServe => {
  let running: ReturnType<typeof start> | undefined;
  let holders = 0;
  let idle: NodeJS.Timeout | undefined;
  const stop = (): void => {
    clearTimeout(idle);
    const was = running;
    running = undefined;
    void was?.then((held) => held?.child.kill());
  };
  return {
    hold: async () => {
      // ponytail: a daemon that crashes leaves the server running until the owner's next reboot; a pid file would end it on the next start.
      running ??= start().then((held) => { held?.child.once("exit", () => { if (running === started) running = undefined; }); return held; });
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
