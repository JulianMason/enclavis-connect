// Lays out the npm packages for the headless command from the tarballs in artifacts/headless: one
// package per platform holding connectd, and the enclavis-connect-headless launcher, which names
// every platform package as an optional dependency. npm installs only the one whose os and cpu match.
// Windows takes its files from the zip, with connectd.exe in place of connectd.
// No package has an install script. Usage: node scripts/package-npm-headless.mjs [--target <target>],
// after package-headless.mjs. With --target it lays out that one platform and a launcher that names
// only it, for an install check on that platform. It packs and publishes nothing; check with
// npm pack --dry-run in each folder.
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const fail = (message) => { console.error(`package-npm-headless: ${message}`); process.exit(1); };
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const headless = join(root, "artifacts/headless");
const out = join(root, "artifacts/npm");
const version = JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8")).version;
const known = Object.keys(JSON.parse(readFileSync(join(root, "sources/runtime-pins.json"), "utf8")).headless_node).filter((key) => key !== "note");
const asked = process.argv.includes("--target") ? process.argv[process.argv.indexOf("--target") + 1] : undefined;
if (asked !== undefined && !known.includes(asked)) fail(`--target must be one of ${known.join(", ")}`);
const targets = asked === undefined ? known : [asked];
if (!existsSync(join(headless, "SHA256SUMS"))) fail("artifacts/headless/SHA256SUMS is missing: run package-headless.mjs first");
const sums = readFileSync(join(headless, "SHA256SUMS"), "utf8").trim().split("\n").map((line) => line.split(/\s+/));
for (const [digest, file] of sums) if (sha(join(headless, file)) !== digest) fail(`${file} does not match SHA256SUMS`);

const launcherSource = join(root, "packaging/npm/enclavis-connect-headless");
const launcher = JSON.parse(readFileSync(join(launcherSource, "package.json"), "utf8"));
rmSync(out, { recursive: true, force: true });
for (const target of targets) {
  const [os, cpu] = target.split("-");
  const windows = os === "win32";
  const archive = `enclavis-connect-${version}-${target}.${windows ? "zip" : "tar.gz"}`;
  if (!sums.some(([, file]) => file === archive)) fail(`${archive} is missing: build every platform first, or the launcher names a package that does not exist`);
  const runtimeFiles = [windows ? "connectd.exe" : "connectd", windows ? "connectd-runner.exe" : "connectd-runner", "conductor-runtime.cjs", "conductor-runtime-manifest.json", "LICENSE", "NODE_RUNTIME_LICENSE", "THIRD_PARTY_NOTICES"];
  const members = runtimeFiles.map((file) => `enclavis-connect-${version}-${target}/${file}`);
  const folder = join(out, `${launcher.name}-${target}`);
  mkdirSync(folder, { recursive: true });
  // Windows has no unzip; its own tar reads a zip.
  if (windows && process.platform === "win32") execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", join(headless, archive), "-C", folder, "--strip-components", "1", ...members]);
  else if (windows) execFileSync("unzip", ["-q", "-j", join(headless, archive), ...members, "-d", folder]);
  else execFileSync("tar", ["-xzf", join(headless, archive), "-C", folder, "--strip-components", "1", ...members]);
  writeFileSync(join(folder, "package.json"), `${JSON.stringify({ name: `${launcher.name}-${target}`, version, description: `The Enclavis Connect daemon for ${os} ${cpu}, run by ${launcher.name}`, license: launcher.license, repository: launcher.repository, os: [os], cpu: [cpu], files: runtimeFiles }, null, 2)}\n`);
}
const folder = join(out, launcher.name);
cpSync(launcherSource, folder, { recursive: true });
copyFileSync(join(root, "LICENSE"), join(folder, "LICENSE"));
writeFileSync(join(folder, "package.json"), `${JSON.stringify({ ...launcher, version, optionalDependencies: Object.fromEntries(targets.map((target) => [`${launcher.name}-${target}`, version])) }, null, 2)}\n`);
console.log(`npm packages laid out in ${out}`);
