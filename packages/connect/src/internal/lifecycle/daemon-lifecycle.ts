import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { controlSocketPath } from "../control/control-client.js";
import { dataDirectory } from "../persistence/owner-database.js";

export const launchAgentLabel = "com.enclavis.connect.connectd";

const launchAgentsDirectory = (): string => join(process.env.HOME ?? "", "Library", "LaunchAgents");
const launchAgentPath = (): string => join(launchAgentsDirectory(), `${launchAgentLabel}.plist`);
const launchDomain = (): string => `gui/${process.getuid?.() ?? ""}`;
const sidecarPath = (): string => process.env.ENCLAVIS_CONNECT_SIDECAR ?? join(dirname(fileURLToPath(import.meta.url)), "../runtime/connectd-macos-arm64");
const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

const plist = (sidecar: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${launchAgentLabel}</string>
<key>ProgramArguments</key><array><string>${xml(sidecar)}</string></array>
<key>EnvironmentVariables</key><dict><key>ENCLAVIS_CONNECT_DATA_DIR</key><string>${xml(dataDirectory())}</string><key>ENCLAVIS_CONNECT_SOCKET</key><string>${xml(controlSocketPath())}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>${xml(join(dataDirectory(), "connectd.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(dataDirectory(), "connectd.error.log"))}</string>
</dict></plist>
`;

const launchctl = (args: string[], allowFailure = false): string => {
  try {
    return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", allowFailure ? "pipe" : "inherit"] });
  } catch (error) {
    if (allowFailure) return "";
    throw error;
  }
};

const isLoaded = (): boolean => launchctl(["print", `${launchDomain()}/${launchAgentLabel}`], true).length > 0;

export const installDaemon = (): { readonly plistPath: string; readonly sidecarPath: string } => {
  const sidecar = sidecarPath();
  if (!existsSync(sidecar)) throw new Error(`packaged connectd sidecar is missing at ${sidecar}`);
  chmodSync(sidecar, 0o755);
  mkdirSync(launchAgentsDirectory(), { recursive: true, mode: 0o700 });
  mkdirSync(dataDirectory(), { recursive: true, mode: 0o700 });
  const path = launchAgentPath();
  writeFileSync(path, plist(sidecar), { mode: 0o600 });
  chmodSync(path, 0o600);
  return { plistPath: path, sidecarPath: sidecar };
};

export const startInstalledDaemon = (): void => {
  const installed = installDaemon();
  if (!isLoaded()) launchctl(["bootstrap", launchDomain(), installed.plistPath]);
  launchctl(["kickstart", "-k", `${launchDomain()}/${launchAgentLabel}`]);
};

export const stopInstalledDaemon = (): void => {
  if (isLoaded()) launchctl(["bootout", `${launchDomain()}/${launchAgentLabel}`], true);
};

export const uninstallDaemon = (removeState: boolean): void => {
  stopInstalledDaemon();
  const plistPath = launchAgentPath();
  if (existsSync(plistPath)) unlinkSync(plistPath);
  if (removeState) rmSync(dataDirectory(), { recursive: true, force: true });
};

export const installedDaemonPaths = (): readonly string[] => [controlSocketPath(), join(dataDirectory(), "connect.sqlite"), join(dataDirectory(), "connectd.owner.lock")];

export const readInstalledLaunchAgent = (): string | undefined => {
  const path = launchAgentPath();
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
};
