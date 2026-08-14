import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const packagedSidecar = (): string => process.env.ENCLAVIS_CONNECT_SIDECAR ?? join(dirname(fileURLToPath(import.meta.url)), "../../runtime/connectd-macos-arm64");

export const invokePackagedLifecycle = (args: readonly string[]): string => {
  const sidecar = packagedSidecar();
  if (!existsSync(sidecar)) throw new Error(`packaged connectd sidecar is missing at ${sidecar}`);
  return execFileSync(sidecar, ["lifecycle", ...args], {
    encoding: "utf8",
    env: { ...process.env, ENCLAVIS_CONNECT_SIDECAR: sidecar },
    stdio: ["ignore", "pipe", "inherit"],
  });
};
