import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
// The exact name: a glob would also match the SDK tarball beside it.
const npm = join(root, "artifacts", `enclavis-connect-${JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8")).version}.tgz`);
const sidecar = join(root, "artifacts/connectd-macos-arm64");
if (!existsSync(npm) || !existsSync(sidecar)) throw new Error("installed package test requires the packaged npm tarball and exact daemon sidecar");
// macOS's per-user temporary directory can leave too few pathname bytes for
// the Unix-domain control socket. `/tmp` keeps this install proof within the
// platform socket bound while still using a unique disposable directory.
const staging = mkdtempSync(join("/tmp", "enclavis-connect-package-"));
const data = join(staging, "data"); mkdirSync(data, { recursive: true });
const env = { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: join(data, "connectd.sock"), ENCLAVIS_CONNECT_SIDECAR: sidecar };
const daemon = spawn(sidecar, [], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
let daemonError = "";
daemon.stderr.setEncoding("utf8"); daemon.stderr.on("data", (chunk) => { daemonError += chunk; });
let daemonOutput = ""; let daemonExit;
daemon.stdout.setEncoding("utf8"); daemon.stdout.on("data", (chunk) => { daemonOutput += chunk; }); daemon.once("exit", (code, signal) => { daemonExit = { code, signal }; });
try {
  execFileSync("npm", ["install", "--ignore-scripts", "--prefix", staging, npm], { cwd: root, env, stdio: "pipe" });
  const entries = execFileSync("tar", ["-tzf", npm], { encoding: "utf8" }).split("\n").filter(Boolean);
  if (entries.some((entry) => /(^|\/)internal(\/|$)|(^|\/)daemon(\.|\/)/.test(entry))) throw new Error("npm tarball contains a private internal or daemon path");
  if (!entries.includes("package/LICENSE") || !entries.includes("package/NODE_RUNTIME_LICENSE")) throw new Error("npm tarball is missing Enclavis or Node runtime license text");
  const runtimePin = JSON.parse(readFileSync(join(root, "sources/runtime-pins.json"), "utf8")).node;
  const runtimeLicense = execFileSync("tar", ["-xOf", npm, "package/NODE_RUNTIME_LICENSE"]);
  if (createHash("sha256").update(runtimeLicense).digest("hex") !== runtimePin.license_sha256) throw new Error("npm Node runtime LICENSE does not match the verified pin");
  const packageRoot = join(staging, "node_modules/enclavis-connect");
  const probe = `for (const spec of ['enclavis-connect','enclavis-connect/client','enclavis-connect/connections','enclavis-connect/catalogue','enclavis-connect/agent-access']) await import(spec); for (const spec of ['enclavis-connect/daemon','enclavis-connect/internal/composition/compose']) { let rejected=false; try { await import(spec); } catch { rejected=true; } if (!rejected) throw new Error(spec+' unexpectedly resolved'); }`;
  execFileSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: staging, env, stdio: "pipe" });
  let output = ""; let lastError = ""; const cli = join(staging, "node_modules/.bin/enclavis-connect");
  for (let attempt = 0; attempt < 100; attempt++) { try { output = execFileSync(cli, ["status"], { cwd: staging, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); break; } catch (error) { lastError = error instanceof Error ? `${error.message}; ${String(error.stderr ?? "")}` : String(error); if (daemonExit !== undefined) break; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } }
  let status;
  try { status = JSON.parse(output); } catch { /* the diagnostic below includes the raw answer */ }
  if (status?.schema !== "ControlStatusV1") throw new Error(`installed .bin/enclavis-connect did not reach the packaged daemon: ${lastError}; output=${output.slice(-4_096)}; daemon=${daemonError.slice(-4_096)}; stdout=${daemonOutput.slice(-1_024)}; exit=${JSON.stringify(daemonExit)}`);
  console.log(JSON.stringify({ status: "installed-package-export-and-cli-pass", package: packageRoot, cli: output.trim() }));
} finally { daemon.kill("SIGTERM"); rmSync(staging, { recursive: true, force: true }); }
