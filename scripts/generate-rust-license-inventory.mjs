import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const manifest = join(root, "apps/desktop/src-tauri/Cargo.toml");
const lock = readFileSync(join(root, "apps/desktop/src-tauri/Cargo.lock"), "utf8");
const locked = [...lock.matchAll(/^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/gm)].map((match) => ({ name: match[1], version: match[2] }));
if (!locked.length) throw new Error("Cargo.lock has no package records");
const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--manifest-path", manifest, "--locked", "--format-version", "1"], { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
const packages = new Map(metadata.packages.map((pkg) => [`${pkg.name}@${pkg.version}`, pkg]));
const entries = locked.map(({ name, version }) => {
  const pkg = packages.get(`${name}@${version}`);
  if (!pkg) throw new Error(`Cargo metadata is missing locked package ${name}@${version}`);
  return { name, version, license: pkg.license ?? null, license_file: pkg.license_file ?? null, source: pkg.source ?? "workspace" };
});
const output = { schema: "TauriRustLicenseInventoryV1", generated_from: "apps/desktop/src-tauri/Cargo.lock", packages: entries };
writeFileSync(join(root, "docs/source/tauri-rust-license-inventory.json"), `${JSON.stringify(output, null, 2)}\n`);
console.log(`generated Rust/Tauri license inventory for ${entries.length} locked packages`);
