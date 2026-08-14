import { mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const artifacts = join(root, "artifacts");
const seaNode = process.env.ENCLAVIS_CONNECT_SEA_NODE ?? process.execPath;
mkdirSync(artifacts, { recursive: true });
const bundle = join(artifacts, "connectd-sea-entry.cjs");
await build({ entryPoints: [join(root, "apps/daemon/dist/main.js")], outfile: bundle, bundle: true, platform: "node", format: "cjs", minify: false });
const config = join(artifacts, "sea-config.json");
const executable = join(artifacts, "connectd-macos-arm64");
rmSync(executable, { force: true });
writeFileSync(config, JSON.stringify({ main: bundle, mainFormat: "commonjs", executable: seaNode, output: executable, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false }, null, 2));
execFileSync(seaNode, ["--build-sea", config], { cwd: root, stdio: "inherit" });
try {
  chmodSync(executable, 0o755);
  writeFileSync(`${executable}.sha256`, `${execFileSync("shasum", ["-a", "256", executable], { encoding: "utf8" }).split(" ")[0]}  connectd-macos-arm64\n`);
  console.log(`created ${executable}`);
} catch (error) {
  console.error("Node SEA executable was built, but artifact hashing failed; unsigned packaging remains unaccepted.");
  throw error;
}
