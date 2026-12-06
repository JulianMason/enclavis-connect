import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";

/**
 * The Connect desktop app this daemon belongs to: the app it was installed
 * from, the one the Linux service names, or the one beside this executable
 * when it runs out of the bundle.
 */
const windowExecutable = (): string | undefined => {
  const app = process.env.ENCLAVIS_CONNECT_INSTALL_PATH;
  const path = app ? join(app, "Contents/MacOS/enclavis-connect-desktop") : process.env.ENCLAVIS_CONNECT_WINDOW_PATH || join(dirname(process.env.ENCLAVIS_CONNECT_SIDECAR ?? process.execPath), "enclavis-connect-desktop");
  return existsSync(path) ? path : undefined;
};

/**
 * Whether the process that opened this socket is the Connect desktop app.
 *
 * Node cannot read a Unix socket's peer, so the app's own executable answers:
 * it gets the socket as fd 3, reads the kernel's record of who connected and
 * checks that code against its own: its signature on a Mac, its bytes on Linux. No app beside this daemon, a
 * check that fails or one that hangs: the answer is no.
 */
export const peerIsConnectWindow = (socket: Socket): Promise<boolean> => new Promise((resolve) => {
  const executable = windowExecutable();
  if (executable === undefined) { resolve(false); return; }
  const check = spawn(executable, ["--connect-peer-check"], { stdio: ["ignore", "ignore", "ignore", socket], timeout: 5_000 });
  check.once("error", () => resolve(false));
  check.once("exit", (code) => resolve(code === 0));
});
