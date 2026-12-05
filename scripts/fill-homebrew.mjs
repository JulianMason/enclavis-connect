// Fills the Homebrew cask and formula in packaging/homebrew with the version and the SHA-256 of the
// built artifacts, into artifacts/homebrew, a tap layout to copy into the published tap.
// Usage: node scripts/fill-homebrew.mjs --download-base https://... [--dmg-arm64 PATH] [--dmg-x64 PATH] [--partial]
// A tarball whose digest does not match SHA256SUMS is refused. A value with no built artifact stays
// unfilled only with --partial, and that output must not be published.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const option = (name) => { const at = process.argv.indexOf(name); return at === -1 ? undefined : process.argv[at + 1]; };
const fail = (message) => { console.error(`fill-homebrew: ${message}`); process.exit(1); };
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const artifacts = join(root, "artifacts");
const version = JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8")).version;
const base = option("--download-base");
if (base === undefined || !/^https:\/\/[^\s"#]+[^/]$/.test(base)) fail("--download-base must be an https address with no trailing slash");
const values = { VERSION: version, DOWNLOAD_BASE: base };

for (const arch of ["arm64", "x64"]) {
  const dmg = option(`--dmg-${arch}`) ?? join(artifacts, `Enclavis-Connect-${version}-macos-${arch}.dmg`);
  if (existsSync(dmg)) values[`SHA256_MACOS_${arch.toUpperCase()}`] = sha(dmg);
}
const sums = join(artifacts, "headless/SHA256SUMS");
if (existsSync(sums)) for (const [digest, file] of readFileSync(sums, "utf8").trim().split("\n").map((line) => line.split(/\s+/))) {
  if (sha(join(artifacts, "headless", file)) !== digest) fail(`${file} does not match SHA256SUMS`);
  const target = new RegExp(`^enclavis-connect-${version.replaceAll(".", "\\.")}-(\\w+)-(\\w+)\\.tar\\.gz$`).exec(file);
  if (target !== null) values[`SHA256_${target[1].toUpperCase()}_${target[2].toUpperCase()}`] = digest;
}

const out = join(artifacts, "homebrew");
rmSync(out, { recursive: true, force: true });
const unfilled = new Set();
for (const folder of ["Casks", "Formula"]) {
  mkdirSync(join(out, folder), { recursive: true });
  for (const file of readdirSync(join(root, "packaging/homebrew", folder))) {
    const text = readFileSync(join(root, "packaging/homebrew", folder, file), "utf8").replace(/@([A-Z0-9_]+)@/g, (all, key) => values[key] ?? (unfilled.add(key), all));
    writeFileSync(join(out, folder, file), text);
  }
}
if (unfilled.size && !process.argv.includes("--partial")) { rmSync(out, { recursive: true, force: true }); fail(`no built artifact for ${[...unfilled].join(", ")}`); }
console.log(`filled ${out}${unfilled.size ? `; not filled, do not publish: ${[...unfilled].join(", ")}` : ""}`);
