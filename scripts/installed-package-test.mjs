import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const tarball = execFileSync("find", [join(root, "artifacts"), "-maxdepth", "1", "-name", "enclavis-connect-*.tgz", "-print", "-quit"], { encoding: "utf8" }).trim();
if (!tarball) throw new Error("installed package test requires npm pack output");
const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-package-"));
try {
  execFileSync("tar", ["-xzf", tarball, "-C", staging]);
  const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n").filter(Boolean);
  if (entries.some((entry) => /(^|\/)internal(\/|$)|(^|\/)daemon(\.|\/)/.test(entry))) throw new Error("npm tarball contains a private internal or daemon path");
  const packageRoot = join(staging, "package");
  mkdirSync(join(staging, "node_modules/@enclavis"), { recursive: true });
  symlinkSync(packageRoot, join(staging, "node_modules/@enclavis/connect"), "dir");
  const probe = `const allowed=['@enclavis/connect','@enclavis/connect/client','@enclavis/connect/connections','@enclavis/connect/catalogue','@enclavis/connect/agent-access']; for (const spec of allowed) await import(spec); for (const spec of ['@enclavis/connect/daemon','@enclavis/connect/internal/composition/compose']) { let rejected=false; try { await import(spec); } catch { rejected=true; } if (!rejected) throw new Error(spec+' unexpectedly resolved'); }`;
  execFileSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: staging, stdio: "pipe" });
  console.log(JSON.stringify({ status: "installed-package-export-boundary-pass", package: packageRoot }));
} finally {
  rmSync(staging, { recursive: true, force: true });
}
