import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runOwnedCommand } from "../../../../../scripts/bounded-io.mjs";

const packagedSidecar = (): string => process.env.ENCLAVIS_CONNECT_SIDECAR ?? join(dirname(fileURLToPath(import.meta.url)), "../runtime/connectd-macos-arm64");

export const invokePackagedLifecycle = async (args: readonly string[]): Promise<string> => {
  const sidecar = packagedSidecar();
  if (!existsSync(sidecar)) throw new Error(`packaged connectd sidecar is missing at ${sidecar}`);
  // npm tarballs normalize non-bin file modes. Repair the executable bit at
  // first explicit lifecycle use; no install/postinstall script is required.
  try { accessSync(sidecar, constants.X_OK); }
  catch { if (process.env.ENCLAVIS_CONNECT_SIDECAR) throw new Error("The packaged service is not executable."); chmodSync(sidecar, 0o755); }
  // The lifecycle finds the conductor files itself: beside the npm sidecar, or in the app's Resources.
  const timeoutMs = ["start", "restart", "install", "upgrade"].includes(args[0] ?? "") ? 180_000 : 30_000;
  return runOwnedCommand(sidecar, ["lifecycle", ...args], { encoding: "utf8", env: { ...process.env, ENCLAVIS_CONNECT_SIDECAR: sidecar }, stdio: ["ignore", "pipe", "inherit"], timeoutMs, label: `CLI lifecycle ${args.join(" ")}` });
};
