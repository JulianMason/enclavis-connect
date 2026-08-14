import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const manifest = join(root, "apps/desktop/src-tauri/Cargo.toml");
const lock = readFileSync(join(root, "apps/desktop/src-tauri/Cargo.lock"), "utf8");
const locked = [...lock.matchAll(/^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/gm)].map((match) => ({ name: match[1], version: match[2] }));
const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--manifest-path", manifest, "--locked", "--format-version", "1"], { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
const packages = new Map(metadata.packages.map((pkg) => [`${pkg.name}@${pkg.version}`, pkg]));
const outputDir = join(root, "apps/desktop/src-tauri/resources/licenses"); rmSync(outputDir, { recursive: true, force: true }); mkdirSync(outputDir, { recursive: true });
const entries = locked.map(({ name, version }) => {
  const pkg = packages.get(`${name}@${version}`); if (!pkg) throw new Error(`Cargo metadata is missing locked package ${name}@${version}`);
  const packageDir = dirname(pkg.manifest_path); const candidates = [pkg.license_file, "LICENSE", "LICENSE-MIT", "LICENSE-APACHE", "LICENCE", "COPYING"].filter(Boolean).map((candidate) => candidate.startsWith("/") ? candidate : join(packageDir, candidate));
  const licensePath = candidates.find((candidate) => existsSync(candidate)) ?? (pkg.source == null && existsSync(join(root, "LICENSE")) ? join(root, "LICENSE") : undefined);
  if (!licensePath && !pkg.license) throw new Error(`unclassified Cargo license for ${name}@${version}`);
  const text = licensePath ? readFileSync(licensePath) : Buffer.from(`SPDX expression: ${pkg.license}\n`);
  const outputName = `${name.replaceAll(/[^A-Za-z0-9._-]/g, "_")}-${version}.LICENSE.txt`; writeFileSync(join(outputDir, outputName), text);
  return { name, version, license: pkg.license ?? null, license_file: pkg.license_file ?? null, source: pkg.source ?? "workspace", bundled_text: `resources/licenses/${outputName}`, text_sha256: createHash("sha256").update(text).digest("hex") };
});
const output = { schema: "TauriRustLicenseInventoryV2", generated_from: "apps/desktop/src-tauri/Cargo.lock", packages: entries };
writeFileSync(join(root, "docs/source/tauri-rust-license-inventory.json"), `${JSON.stringify(output, null, 2)}\n`);
console.log(`generated Rust/Tauri license inventory with bundled texts for ${entries.length} locked packages`);
