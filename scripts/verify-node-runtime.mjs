import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const pins = JSON.parse(readFileSync(join(root, "sources/runtime-pins.json"), "utf8"));
// The pinned Node for this machine: Apple silicon and Intel Macs each run their own build.
const hostTarget = `${process.platform}-${process.arch}`;
const hostPin = pins.headless_node[hostTarget];
if (hostPin === undefined || typeof hostPin === "string") throw new Error(`no pinned Node runtime for ${hostTarget}`);
const pin = { ...pins.node, url: `https://nodejs.org/dist/v${pins.node.version}/${hostPin.archive}`, sha256: hostPin.sha256 };
const cache = process.env.PUBLIC_SOURCE_CACHE ?? join(root, ".cache/public-sources");
const archive = join(cache, hostPin.archive);
const extracted = join(cache, hostPin.archive.replace(/\.tar\.gz$/, ""));
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
mkdirSync(cache, { recursive: true });
if (!existsSync(archive)) execFileSync("curl", ["-fsSL", pin.url, "-o", archive], { stdio: "inherit" });
if (sha(archive) !== pin.sha256) throw new Error(`Node runtime archive digest mismatch: expected ${pin.sha256}`);
const node = join(extracted, "bin", "node");
if (!existsSync(node)) execFileSync("tar", ["-xzf", archive, "-C", cache], { stdio: "inherit" });
if (!existsSync(node) || !statSync(node).isFile()) throw new Error(`verified Node runtime is missing at ${node}`);
const license = join(extracted, "LICENSE");
if (sha(license) !== pin.license_sha256) throw new Error(`Node runtime LICENSE digest mismatch: expected ${pin.license_sha256}`);
const version = execFileSync(node, ["--version"], { encoding: "utf8" }).trim();
if (version !== `v${pin.version}`) throw new Error(`verified Node runtime version mismatch: ${version}`);
if (process.argv.includes("--path")) process.stdout.write(`${node}\n`);
else console.log(`verified Node ${version} ${hostTarget} archive sha256=${pin.sha256} LICENSE sha256=${pin.license_sha256}`);
