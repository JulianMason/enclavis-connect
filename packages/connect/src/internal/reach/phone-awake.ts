/*
 * Keep awake for the phone remote: while the remote is on and a phone is paired, this Mac does not
 * sleep while it is on power, so the phone still reaches it. macOS's own caffeinate holds the
 * assertion: -s holds it on power only, and -w ends it when Connect ends. On battery the Mac sleeps
 * as it always does. See docs/design/phone-remote.md.
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface PhoneAwake {
  /** Holds the keep awake when wanted, and lets it go when not. */
  sync(wanted: boolean): void;
  close(): void;
}

export const createPhoneAwake = (): PhoneAwake => {
  let held: ChildProcess | undefined;
  const release = (): void => { held?.kill(); held = undefined; };
  return {
    sync: (wanted) => {
      if (!wanted || process.platform !== "darwin") return release();
      if (held !== undefined) return;
      const child = spawn("/usr/bin/caffeinate", ["-s", "-w", String(process.pid)], { stdio: "ignore" });
      const ended = (): void => { if (held === child) held = undefined; };
      child.on("error", ended);
      child.on("exit", ended);
      held = child;
    },
    close: release,
  };
};
