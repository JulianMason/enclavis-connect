/**
 * The settings Connect takes from its environment, and the one module that reads them.
 * Each is read when Connect asks for it, so a start reads what that process was given.
 * A setting saved in the Connect window wins over each variable that has one. None of
 * them turns off an approval rule or the public address check. Only the headless setting
 * changes the window guard, and only for the owner's own command line with an explicit
 * confirm or a tab opened from its one time link (browser-access.ts). Only the OTLP headers carry a secret. Documented in docs/release/install.md.
 */
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const NAMES = {
  harnessPort: "ENCLAVIS_CONNECT_HARNESS_PORT",
  apiPort: "ENCLAVIS_CONNECT_API_PORT",
  dataDirectory: "ENCLAVIS_CONNECT_DATA_DIR",
  sourceRoot: "ENCLAVIS_CONNECT_SOURCE_ROOT",
  updateManifestUrl: "ENCLAVIS_CONNECT_UPDATE_MANIFEST_URL",
  updatePublicKey: "ENCLAVIS_CONNECT_UPDATE_PUBLIC_KEY",
  telemetryEndpoint: "OTEL_EXPORTER_OTLP_ENDPOINT",
  telemetryHeaders: "OTEL_EXPORTER_OTLP_HEADERS",
  headless: "ENCLAVIS_CONNECT_HEADLESS",
  credentialKeyFile: "ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE",
  scratchKeychain: "ENCLAVIS_CONNECT_SCRATCH_KEYCHAIN",
  scratchPairing: "ENCLAVIS_CONNECT_SCRATCH_PAIRING_MS",
  scratchWebSockets: "ENCLAVIS_CONNECT_SCRATCH_WEBSOCKETS",
  scratchPlanSignIn: "ENCLAVIS_CONNECT_SCRATCH_PLAN_SIGN_IN",
  runner: "ENCLAVIS_CONNECT_RUNNER",
  testRunnerPin: "ENCLAVIS_CONNECT_TEST_RUNNER_PIN",
  testTeamListStale: "ENCLAVIS_CONNECT_TEST_TEAM_LIST_STALE_MS",
} as const;
type Setting = keyof typeof NAMES;
const read = (setting: Setting): string | undefined => process.env[NAMES[setting]];
const port = (value: string | undefined): number | undefined => { const number = Number(value); return Number.isInteger(number) && number >= 1024 && number <= 65_535 ? number : undefined; };

export const connectEnvironment = {
  /** The port harnesses reach Connect at, used when Connect has no port of its own yet. */
  harnessPort: (): number | undefined => port(read("harnessPort")),
  /** The port the control API listens on when it is turned on and has no port of its own yet. */
  apiPort: (): number | undefined => port(read("apiPort")),
  dataDirectory: (): string | undefined => read("dataDirectory"),
  sourceRoot: (): string | undefined => read("sourceRoot"),
  /** Read only by a build that does not carry its own update settings; a release build ignores both. */
  updateManifestUrl: (): string | undefined => read("updateManifestUrl"),
  updatePublicKey: (): string | undefined => read("updatePublicKey"),
  telemetryEndpoint: (): string | undefined => read("telemetryEndpoint"),
  telemetryHeaders: (): string | undefined => read("telemetryHeaders"),
  /** A file that holds the sealed file store's key, such as a container secret. Connect reads it and never writes a key of its own. */
  credentialKeyFile: (): string | undefined => read("credentialKeyFile") || undefined,
  /**
   * The owner chose to run Connect with no window, set to "on": by hand, or by the Linux service
   * command, the Docker image or the Windows service, which set it. A Linux desktop install does not.
   * Only then may the owner do a window only action from their own command line with an explicit confirm.
   */
  headless: (): boolean => read("headless") === "on",
  /** No Mac desktop here: secrets go in a sealed file and nothing asks the Mac keychain or opens a window. */
  noMacDesktop: (): boolean => process.platform !== "darwin" || read("headless") === "on",
  /**
   * Set to "mock" for a scratch Connect only: a browser started with --use-mock-keychain keeps
   * its logins under the fixed key "mock_password", so Connect reads them with that key and
   * never asks the keychain. A Connect on its default data folder ignores it.
   */
  scratchKeychain: (): boolean => read("scratchKeychain") === "mock" && read("dataDirectory") !== undefined && read("dataDirectory") !== defaultDataDirectory(),
  /** How long a phone pairing code lasts, shorter only for a scratch Connect, so a test sees one expire. Never longer than five minutes. */
  pairingMs: (): number => {
    const asked = read("dataDirectory") !== undefined && read("dataDirectory") !== defaultDataDirectory() ? Number(read("scratchPairing")) : 0;
    return Number.isInteger(asked) && asked > 0 ? Math.min(asked, 5 * 60_000) : 5 * 60_000;
  },
  /** How old the team's member list may grow before the tray says so: an hour, shorter only for a scratch Connect, so a test sees it. */
  teamListStaleMs: (): number => {
    const asked = read("dataDirectory") !== undefined && read("dataDirectory") !== defaultDataDirectory() ? Number(read("testTeamListStale")) : 0;
    return Number.isInteger(asked) && asked > 0 ? Math.min(asked, 60 * 60_000) : 60 * 60_000;
  },
  /**
   * Loopback WebSocket services a paired device may open, for a scratch Connect only, as JSON:
   * {"name":{"port":4000,"paths":["/ws"]}}. A Connect on its default data folder opens none.
   */
  scratchWebSockets: (): Record<string, { readonly port: number; readonly paths: readonly string[] }> => {
    const scratch = read("dataDirectory") !== undefined && read("dataDirectory") !== defaultDataDirectory();
    let asked: unknown;
    try { asked = scratch ? JSON.parse(read("scratchWebSockets") ?? "{}") : {}; } catch { return {}; }
    const targets: Record<string, { readonly port: number; readonly paths: readonly string[] }> = {};
    for (const [name, target] of Object.entries(typeof asked === "object" && asked !== null ? asked : {}) as [string, { port?: unknown; paths?: unknown }][]) {
      const at = port(String(target?.port));
      const paths = Array.isArray(target?.paths) ? target.paths.filter((path): path is string => typeof path === "string" && path.startsWith("/")) : [];
      if (at !== undefined && paths.length > 0) targets[name] = { port: at, paths };
    }
    return targets;
  },
  /** A loopback address that stands in for every plan's own sign in address, for a scratch Connect only, so a test signs in to a plan by its name without the provider. */
  scratchPlanSignIn: (): string | undefined => {
    if (read("dataDirectory") === undefined || read("dataDirectory") === defaultDataDirectory()) return undefined;
    try { const address = new URL(read("scratchPlanSignIn") ?? ""); return address.protocol === "http:" && address.hostname === "127.0.0.1" ? address.origin : undefined; } catch { return undefined; }
  },
  /**
   * The Enclavis runner a Connect on a named data folder reaches, as JSON: {"command":"/path/enclavis","baseDir":"/path/home"}.
   * Undefined on the default data folder, which finds the installed runner. Null on a named data
   * folder with none named, so such a Connect never reaches the runner installed on this computer.
   * "discover" finds it as the installed Connect does, only under a HOME that is not the account's own.
   */
  runner: (): { readonly command: string; readonly baseDir: string } | null | undefined => {
    if (read("dataDirectory") === undefined || read("dataDirectory") === defaultDataDirectory()) return undefined;
    if (read("runner") === "discover") return homedir() !== userInfo().homedir ? undefined : null;
    let asked: { command?: unknown; baseDir?: unknown } | undefined;
    try { asked = JSON.parse(read("runner") ?? "null") as typeof asked; } catch { return null; }
    return typeof asked?.command === "string" && typeof asked.baseDir === "string" ? { command: asked.command, baseDir: asked.baseDir } : null;
  },
  /**
   * A file that holds the runner pin Set up this computer uses, as JSON: {"url":"...","sha256":"...","version":"..."},
   * for a scratch Connect only. Undefined on the default data folder, which ignores it and uses the shipped pin.
   * Null on a named data folder with none set: such a Connect never reads the shipped pin, so it downloads nothing.
   * A missing file is no pin. Only this pin may name http on 127.0.0.1.
   */
  testRunnerPin: (): string | null | undefined => read("dataDirectory") !== undefined && read("dataDirectory") !== defaultDataDirectory() ? read("testRunnerPin") || null : undefined,
};

/** The command that starts or stops Connect: the launch agent on a Mac, the service command elsewhere (a systemd user service on Linux, the start at sign in on Windows). */
export const serviceCommand = (verb: "start" | "stop"): string => process.platform === "darwin" ? `enclavis-connect ${verb}` : `enclavis-connect service ${verb}`;

/** Where Connect keeps its data when no folder is named: Application Support on a Mac, the local app data folder on Windows, the XDG data folder elsewhere. */
export const defaultDataDirectory = (): string => process.platform === "darwin"
  ? join(homedir(), "Library", "Application Support", "Enclavis Connect")
  : process.platform === "win32" ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Enclavis Connect")
  : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "enclavis-connect");

/**
 * The owner's socket. ENCLAVIS_CONNECT_SOCKET wins. On Linux the default data folder puts it in
 * $XDG_RUNTIME_DIR, which is private to the user and cleared at logout. A shell without that
 * variable, such as cron, finds the same folder at /run/user/<uid>. Elsewhere, and for a named
 * data folder, it is connectd.sock in the data folder, so two data folders never share one socket.
 */
export const defaultSocketPath = (data: string): string => {
  if (process.env.ENCLAVIS_CONNECT_SOCKET) return process.env.ENCLAVIS_CONNECT_SOCKET;
  const user = process.platform === "linux" ? `/run/user/${process.getuid?.()}` : undefined;
  const runtime = process.platform !== "linux" || data !== defaultDataDirectory() ? undefined : process.env.XDG_RUNTIME_DIR || (user !== undefined && existsSync(user) ? user : undefined);
  return runtime === undefined ? join(data, "connectd.sock") : join(runtime, "enclavis-connect.sock");
};

/** Where the service writes connectd.log and connectd.error.log: the XDG state folder for the default Linux data folder, else the data folder. */
export const serviceLogDirectory = (data: string): string => process.platform === "linux" && data === defaultDataDirectory()
  ? join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "enclavis-connect")
  : data;

/**
 * Each variable this process was given, by name and never by value, and whether it is
 * in use or a setting saved in Connect wins over it.
 */
export const environmentInUse = (facts: { readonly harnessPort?: number; readonly apiPort?: number; readonly telemetryFromEnvironment: boolean }): readonly { readonly name: string; readonly used: boolean }[] =>
  (Object.keys(NAMES) as Setting[]).filter((setting) => read(setting) !== undefined).map((setting) => ({
    name: NAMES[setting],
    used: setting === "harnessPort" ? connectEnvironment.harnessPort() === facts.harnessPort
      : setting === "apiPort" ? connectEnvironment.apiPort() === facts.apiPort
      : setting === "telemetryEndpoint" || setting === "telemetryHeaders" ? facts.telemetryFromEnvironment
      : true,
  }));
