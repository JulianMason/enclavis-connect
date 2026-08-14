import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const launchAgentLabel = "com.enclavis.connect.connectd";
const dataDirectory = (): string =>
  process.env.ENCLAVIS_CONNECT_DATA_DIR ?? join(homedir(), "Library", "Application Support", "Enclavis Connect");
const socketPath = (): string =>
  process.env.ENCLAVIS_CONNECT_SOCKET ?? join(dataDirectory(), "connectd.sock");
const launchAgentPath = (): string => join(homedir(), "Library", "LaunchAgents", `${launchAgentLabel}.plist`);
const launchDomain = (): string => `gui/${process.getuid?.() ?? ""}`;
const sidecarPath = (): string => process.env.ENCLAVIS_CONNECT_SIDECAR ?? process.execPath;
const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const launchAgentPlist = (): string => {
  const data = dataDirectory();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${launchAgentLabel}</string>
<key>ProgramArguments</key><array><string>${xml(sidecarPath())}</string></array>
<key>EnvironmentVariables</key><dict><key>ENCLAVIS_CONNECT_DATA_DIR</key><string>${xml(data)}</string><key>ENCLAVIS_CONNECT_SOCKET</key><string>${xml(socketPath())}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>${xml(join(data, "connectd.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(data, "connectd.error.log"))}</string>
</dict></plist>
`;
};

const launchctl = (args: readonly string[], allowFailure = false): string => {
  try {
    return execFileSync("launchctl", [...args], { encoding: "utf8", stdio: ["ignore", "pipe", allowFailure ? "pipe" : "inherit"] });
  } catch (error) {
    if (allowFailure) return "";
    throw error;
  }
};

const loaded = (): boolean => launchctl(["print", `${launchDomain()}/${launchAgentLabel}`], true).length > 0;

const install = (): void => {
  const sidecar = sidecarPath();
  if (!existsSync(sidecar)) throw new Error(`packaged connectd sidecar is missing at ${sidecar}`);
  chmodSync(sidecar, 0o755);
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true, mode: 0o700 });
  mkdirSync(dataDirectory(), { recursive: true, mode: 0o700 });
  const path = launchAgentPath();
  writeFileSync(path, launchAgentPlist(), { mode: 0o600 });
  chmodSync(path, 0o600);
  if (!loaded()) launchctl(["bootstrap", launchDomain(), path]);
};

const start = (): void => {
  install();
  launchctl(["kickstart", "-k", `${launchDomain()}/${launchAgentLabel}`]);
};

const stop = (): void => {
  if (loaded()) launchctl(["bootout", `${launchDomain()}/${launchAgentLabel}`], true);
};

const uninstall = (removeState: boolean): void => {
  stop();
  const path = launchAgentPath();
  if (existsSync(path)) unlinkSync(path);
  if (removeState) rmSync(dataDirectory(), { recursive: true, force: true });
};

/** The only host lifecycle interface. Returns false when args target the daemon product path. */
export const runLifecycleCommand = (args: readonly string[]): boolean => {
  if (args[0] !== "lifecycle") return false;
  const command = args[1] ?? "status";
  if (command === "install") install();
  else if (command === "start") start();
  else if (command === "stop") stop();
  else if (command === "uninstall") {
    const remove = args.includes("--remove");
    const preserve = args.includes("--preserve");
    if (remove === preserve) throw new Error("usage: connectd lifecycle uninstall --preserve | --remove");
    uninstall(remove);
  } else if (command === "status") {
    process.stdout.write(`${JSON.stringify({ installed: existsSync(launchAgentPath()), running: loaded(), sidecar: sidecarPath(), dataDirectory: dataDirectory() })}\n`);
  } else {
    throw new Error("usage: connectd lifecycle install | start | stop | uninstall --preserve|--remove | status");
  }
  return true;
};
