import { copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";

let launcher: string | undefined;
afterAll(() => { if (launcher !== undefined) rmSync(dirname(launcher), { recursive: true, force: true }); launcher = undefined; });

/**
 * Writes a stand-in agent binary that runs `script` with the shell, and gives back its path.
 *
 * macOS checks every new executable file the first time it runs, and in a full
 * test run those checks wait on one another for seconds. So each stand-in is a
 * link to one launcher, checked once, that reads the script written beside it.
 *
 * Connect on Windows starts only `name.exe`. There the stand-in is `name.exe`, a
 * copy of `tests/support/stand-in.rs` built once before the suite, which runs the
 * same script with the Git for Windows shell.
 */
export const writeFakeBinary = (path: string, script: string): string => {
  writeFileSync(`${path}.script`, script.replace(/^#!\/bin\/sh\n/, ""));
  if (process.platform === "win32") {
    const standIn = process.env.ENCLAVIS_CONNECT_TEST_STAND_IN;
    if (standIn === undefined) throw new Error("set ENCLAVIS_CONNECT_TEST_STAND_IN to a stand-in.exe built from tests/support/stand-in.rs");
    copyFileSync(standIn, `${path}.exe`);
    return `${path}.exe`;
  }
  if (launcher === undefined) {
    const folder = mkdtempSync(join(tmpdir(), "connect-fake-binary-"));
    launcher = join(folder, "launcher");
    writeFileSync(launcher, '#!/bin/sh\n. "$0.script"\n', { mode: 0o755 });
  }
  rmSync(path, { force: true });
  symlinkSync(launcher, path);
  return path;
};
