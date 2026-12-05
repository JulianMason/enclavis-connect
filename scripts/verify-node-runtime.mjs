import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

// Verifies the pinned official Node archive for this machine. The node pin is the canonical
// record; headless_node holds the other platforms' digests from the same SHASUMS256.txt.
const root = fileURLToPath(new URL("..", import.meta.url));
const pins = JSON.parse(readFileSync(join(root, "sources/runtime-pins.json"), "utf8"));
const host = `${process.platform}-${process.arch}`;
const pin = pins.headless_node[host];
if (pin === undefined || host === "note") throw new Error(`no pinned Node runtime for ${host}`);
const cache = process.env.PUBLIC_SOURCE_CACHE ?? join(root, ".cache/public-sources");
const archive = join(cache, pin.archive);
const extracted = join(cache, pin.archive.replace(/\.tar\.gz$/, ""));
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
mkdirSync(cache, { recursive: true });
if (!existsSync(archive)) execFileSync("curl", ["-fsSL", `https://nodejs.org/dist/v${pins.node.version}/${pin.archive}`, "-o", archive], { stdio: "inherit" });
if (sha(archive) !== pin.sha256) throw new Error(`Node runtime archive digest mismatch: expected ${pin.sha256}`);
const node = join(extracted, "bin", "node");
if (!existsSync(node)) execFileSync("tar", ["-xzf", archive, "-C", cache], { stdio: "inherit" });
if (!existsSync(node) || !statSync(node).isFile()) throw new Error(`verified Node runtime is missing at ${node}`);
const license = join(extracted, "LICENSE");
if (sha(license) !== pins.node.license_sha256) throw new Error(`Node runtime LICENSE digest mismatch: expected ${pins.node.license_sha256}`);
const version = execFileSync(node, ["--version"], { encoding: "utf8" }).trim();
if (version !== `v${pins.node.version}`) throw new Error(`verified Node runtime version mismatch: ${version}`);
if (process.argv.includes("--path")) process.stdout.write(`${node}\n`);
else console.log(`verified Node ${version} ${host} archive sha256=${pin.sha256} LICENSE sha256=${pins.node.license_sha256}`);
