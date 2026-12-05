/**
 * The settings Connect takes from its environment, and the one module that reads them.
 * Each is read when Connect asks for it, so a start reads what that process was given.
 * A setting saved in the Connect window wins over each variable that has one. None of
 * them turns off an approval rule or the public address check. Only the headless setting
 * changes the window guard, and only for the owner's own command line with an explicit
 * confirm. Only the OTLP headers carry a secret. Documented in docs/release/install.md.
 */
import { homedir } from "node:os";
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
  /**
   * The owner runs Connect with no window, set to "on". Off by default. Only then may the owner do
   * a window only action from their own command line with an explicit confirm.
   */
  headless: (): boolean => read("headless") === "on",
  /** No Mac desktop here: secrets go in a sealed file and nothing asks the Mac keychain or opens a window. */
  noMacDesktop: (): boolean => process.platform !== "darwin" || read("headless") === "on",
};

/** Where Connect keeps its data when no folder is named: Application Support on a Mac, the local app data folder on Windows, the XDG data folder elsewhere. */
export const defaultDataDirectory = (): string => process.platform === "darwin"
  ? join(homedir(), "Library", "Application Support", "Enclavis Connect")
  : process.platform === "win32" ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Enclavis Connect")
  : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "enclavis-connect");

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
