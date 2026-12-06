// Runs the connectd from the platform package npm installed beside this one. npm installs only the
// optional dependency whose os and cpu match this machine, so nothing runs at install time.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { dirname, join } from "node:path";

export const launch = (mode) => {
  const name = `enclavis-connect-headless-${process.platform}-${process.arch}`;
  let folder;
  try { folder = dirname(createRequire(import.meta.url).resolve(`${name}/package.json`)); } catch {
    console.error(`Enclavis Connect has no build for ${process.platform} ${process.arch}, or npm skipped optional packages. Install again without --omit=optional.`);
    process.exit(1);
  }
  const program = join(folder, process.platform === "win32" ? "connectd.exe" : "connectd");
  const child = spawn(program, [...(mode === undefined ? [] : [mode]), ...process.argv.slice(2)], { stdio: "inherit" });
  // On Windows the child shares this console and gets Ctrl+C itself, and kill would end it at once,
  // so the launcher only waits for it to exit.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { if (process.platform !== "win32") child.kill(signal); });
  child.on("error", (error) => { console.error(`Could not start ${program}: ${error.message}`); process.exit(1); });
  child.on("exit", (code, signal) => process.exit(signal === null ? code ?? 1 : 128 + constants.signals[signal]));
};
