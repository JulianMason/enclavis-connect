import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";

let launcher: string | undefined;
afterAll(() => { if (launcher !== undefined) rmSync(dirname(launcher), { recursive: true, force: true }); launcher = undefined; });

/**
 * Writes a stand-in agent binary that runs `script` with the shell.
 *
 * macOS checks every new executable file the first time it runs, and in a full
 * test run those checks wait on one another for seconds. So each stand-in is a
 * link to one launcher, checked once, that reads the script written beside it.
 */
export const writeFakeBinary = (path: string, script: string): void => {
  if (launcher === undefined) {
    const folder = mkdtempSync(join(tmpdir(), "connect-fake-binary-"));
    launcher = join(folder, "launcher");
    writeFileSync(launcher, '#!/bin/sh\n. "$0.script"\n', { mode: 0o755 });
  }
  writeFileSync(`${path}.script`, script.replace(/^#!\/bin\/sh\n/, ""));
  rmSync(path, { force: true });
  symlinkSync(launcher, path);
};
