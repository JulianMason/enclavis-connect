#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const manifestPath = join(root, "apps/desktop/src-tauri/Cargo.toml");
const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--manifest-path", manifestPath, "--locked", "--format-version", "1"], { cwd: root, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 }));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const orderedPackages = [...metadata.packages].sort((a, b) => compare(`${a.name}@${a.version}`, `${b.name}@${b.version}`));
const ids = ["LLVM-exception", "LGPL-2.1-or-later", "Apache-2.0", "BSD-3-Clause", "Unicode-3.0", "CC0-1.0", "MIT-0", "0BSD", "MPL-2.0", "Unlicense", "ISC", "Zlib", "MIT"];
const expressionIds = (expression) => {
  if (typeof expression !== "string") throw new Error("Cargo package has no SPDX expression");
  const found = ids.filter((id) => new RegExp(`(?:^|[ ()+/])${id.replaceAll(".", "\\.")}(?:$|[ ()+/])`).test(expression));
  if (!found.length) throw new Error(`unclassified Cargo SPDX expression ${expression}`);
  return found;
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const stableBytes = (bytes) => Buffer.from(bytes.toString("utf8").replaceAll("\r\n", "\n").replaceAll("\r", "\n").normalize("NFC"));
const filesFor = (directory) => readdirSync(directory).filter((name) => /^(?:license|licen[cs]e|copying|unlicense|copyright)/i.test(name)).map((name) => join(directory, name)).filter((path) => { try { return readFileSync(path).length >= 300; } catch { return false; } });
const marker = {
  "0BSD": /zero-clause|permission to use, copy, modify, and\/or distribute/i,
  "Apache-2.0": /apache license,? version 2\.0/i,
  MIT: /permission is hereby granted, free of charge/i,
  "MIT-0": /mit no attribution|permission is hereby granted, free of charge.*without restriction/i,
  "BSD-3-Clause": /neither the name of .* nor the names of its contributors/i,
  Zlib: /provided ['"]as-is['"]|zlib license/i,
  "MPL-2.0": /mozilla public license version 2\.0/i,
  "CC0-1.0": /creative commons zero|cc0 1\.0/i,
  "Unicode-3.0": /unicode license agreement/i,
  ISC: /permission to use, copy, modify, and\/or distribute this software/i,
  Unlicense: /free and unencumbered software/i,
  "LGPL-2.1-or-later": /gnu lesser general public license/i,
  "LLVM-exception": /llvm exception/i,
};
const localText = (pkg, id) => {
  const directory = dirname(pkg.manifest_path);
  const candidates = filesFor(directory);
  if (pkg.license_file) {
    const path = join(directory, pkg.license_file);
    if (!existsSync(path)) throw new Error(`${pkg.name}@${pkg.version}: Cargo license_file is missing`);
    return { path: `${pkg.name}@${pkg.version}/${pkg.license_file}`, bytes: stableBytes(readFileSync(path)) };
  }
  const matching = candidates.filter((path) => marker[id]?.test(readFileSync(path, "utf8")) || path.toLowerCase().includes(id.toLowerCase().replaceAll("-", "")));
  if (matching.length === 1) return { path: `${pkg.name}@${pkg.version}/${matching[0].slice(directory.length + 1)}`, bytes: stableBytes(readFileSync(matching[0])) };
  if (matching.length > 1) { const path = matching.sort()[0]; return { path: `${pkg.name}@${pkg.version}/${path.slice(directory.length + 1)}`, bytes: stableBytes(readFileSync(path)) }; }
  const fallback = join(root, "docs/source/spdx", `${id}.txt`);
  if (existsSync(fallback)) return { path: `docs/source/spdx/${id}.txt`, bytes: stableBytes(readFileSync(fallback)) };
  const canonical = orderedPackages.flatMap((candidate) => filesFor(dirname(candidate.manifest_path)).map((path) => ({ candidate, path }))).filter(({ path }) => marker[id]?.test(readFileSync(path, "utf8")) || path.toLowerCase().includes(id.toLowerCase().replaceAll("-", ""))).sort((a, b) => compare(`${a.candidate.name}/${a.path}`, `${b.candidate.name}/${b.path}`))[0];
  if (canonical) return { path: `spdx/${id}.txt`, bytes: stableBytes(readFileSync(canonical.path)) };
  throw new Error(`${pkg.name}@${pkg.version}: no package-local licence text for ${id}`);
};
const outputDir = join(root, "apps/desktop/src-tauri/resources/licenses");
rmSync(outputDir, { recursive: true, force: true }); mkdirSync(outputDir, { recursive: true });
const packages = orderedPackages.map((pkg) => {
  const expression = pkg.license; const packageIds = expressionIds(expression); const covers = packageIds.map((id) => ({ id, source: localText(pkg, id) }));
  const outputName = `${pkg.name.replaceAll(/[^A-Za-z0-9._-]/g, "_")}-${pkg.version}.LICENSE.txt`;
  const body = Buffer.from([`Package: ${pkg.name}@${pkg.version}`, `Declared SPDX expression: ${expression}`, ...covers.flatMap(({ id, source }) => [``, `===== ${id} =====`, `Source: ${source.path}`, source.bytes.toString("utf8").trimEnd()]), ""].join("\n"));
  writeFileSync(join(outputDir, outputName), body);
  return { name: pkg.name, version: pkg.version, license: expression, source: pkg.source ?? "workspace", bundled_text: `resources/licenses/${outputName}`, text_sha256: digest(body), covers: covers.map(({ id, source }) => ({ spdx: id, source_path: source.path, source_sha256: digest(source.bytes) })) };
});
const inventory = { schema: "TauriRustLicenseInventoryV4", generated_from: "apps/desktop/src-tauri/Cargo.lock", packages };
writeFileSync(join(root, "docs/source/tauri-rust-license-inventory.json"), `${JSON.stringify(inventory, null, 2)}\n`);
const groups = [];
for (let index = 0; index < packages.length; index += 25) groups.push(digest(Buffer.from(packages.slice(index, index + 25).map((pkg) => `${pkg.name}@${pkg.version}:${pkg.text_sha256}:${pkg.covers.map((cover) => `${cover.spdx}:${cover.source_sha256}`).join(",")}`).join("\n"))));
console.log(`license record groups=${groups.join(",")}`);
console.log(`license group4 records=${packages.slice(75, 100).map((pkg) => `${pkg.name}@${pkg.version}:${pkg.text_sha256}:${pkg.covers.map((cover) => `${cover.spdx}:${cover.source_sha256}`).join(",")}`).join("|")}`);
console.log(`generated Rust/Tauri license inventory with package-local terms for ${packages.length} locked packages`);
