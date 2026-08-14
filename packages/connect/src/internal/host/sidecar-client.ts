import { execFileSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const packagedSidecar = (): string => process.env.ENCLAVIS_CONNECT_SIDECAR ?? join(dirname(fileURLToPath(import.meta.url)), "../runtime/connectd-macos-arm64");

export const invokePackagedLifecycle = (args: readonly string[]): string => {
  const sidecar = packagedSidecar();
  if (!existsSync(sidecar)) throw new Error(`packaged connectd sidecar is missing at ${sidecar}`);
  // npm tarballs normalize non-bin file modes. Repair the executable bit at
  // first explicit lifecycle use; no install/postinstall script is required.
  chmodSync(sidecar, 0o755);
  return execFileSync(sidecar, ["lifecycle", ...args], {
    encoding: "utf8",
    env: { ...process.env, ENCLAVIS_CONNECT_SIDECAR: sidecar },
    stdio: ["ignore", "pipe", "inherit"],
  });
};
