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
const textFiles = [];
for (const pkg of metadata.packages) {
  const directory = dirname(pkg.manifest_path);
  for (const name of readdirSync(directory)) {
    if (!/license|licence|copying|unlicense|copyright/i.test(name)) continue;
    const path = join(directory, name); try { const text = readFileSync(path); if (text.length > 300) textFiles.push({ path, source_path: `${pkg.name}@${pkg.version}/${name}`, name: name.toLowerCase(), text }); } catch {}
  }
}
const identifiers = (expression) => [...new Set((expression ?? "").match(/(?:0BSD|Apache-2\.0|MIT|MIT-0|BSD-3-Clause|Zlib|MPL-2\.0|CC0-1\.0|Unicode-3\.0|ISC|Unlicense|LGPL-2\.1-or-later|LLVM-exception)/g) ?? [])];
const marker = {
  "0BSD": (name, text) => name.includes("0bsd") || /permission to use, copy, modify, and\/or distribute/i.test(text),
  "Apache-2.0": (name, text) => name.includes("apache") || /apache license,? version 2\.0/i.test(text),
  MIT: (name, text) => name.includes("mit") || /permission is hereby granted, free of charge/i.test(text),
  "MIT-0": (name, text) => name.includes("mit-0") || /mit no attribution/i.test(text),
  "BSD-3-Clause": (name, text) => name.includes("bsd") || /neither the name of the .* nor the names of its contributors/i.test(text),
  Zlib: (name, text) => name.includes("zlib") || /provided 'as-is'/i.test(text),
  "MPL-2.0": (name, text) => name.includes("mpl") || /mozilla public license version 2\.0/i.test(text),
  "CC0-1.0": (name, text) => name.includes("cc0") || /creative commons (zero|legal code)/i.test(text),
  "Unicode-3.0": (name, text) => name.includes("unicode") || /unicode license agreement/i.test(text),
  ISC: (name, text) => name.includes("isc") || /permission to use, copy, modify, and\/or distribute this software/i.test(text),
  Unlicense: (name, text) => name.includes("unlicense") || /free and unencumbered software/i.test(text),
  "LGPL-2.1-or-later": (name, text) => name.includes("lgpl") || /gnu lesser general public license/i.test(text),
  "LLVM-exception": (name, text) => name.includes("llvm") || /llvm exception/i.test(text),
};
const canonicalText = (id) => {
  const candidates = textFiles.filter((file) => marker[id]?.(file.name, file.text.toString("utf8")));
  if (!candidates.length && id === "LGPL-2.1-or-later") {
    const path = join(root, "docs/source/spdx/LGPL-2.1-or-later.txt");
    if (existsSync(path)) return { path, source_path: "docs/source/spdx/LGPL-2.1-or-later.txt", name: "LGPL-2.1-or-later.txt", text: readFileSync(path) };
  }
  if (!candidates.length) throw new Error(`no verified licence text found for SPDX identifier ${id}`);
  return candidates.sort((a, b) => a.source_path.localeCompare(b.source_path))[0];
};
const verifiedTexts = new Map();
const textFor = (id) => { if (!verifiedTexts.has(id)) verifiedTexts.set(id, canonicalText(id)); return verifiedTexts.get(id); };
const entries = locked.map(({ name, version }) => {
  const pkg = packages.get(`${name}@${version}`); if (!pkg) throw new Error(`Cargo metadata is missing locked package ${name}@${version}`);
  const licenseIds = identifiers(pkg.license); if (!pkg.license || !licenseIds.length) throw new Error(`unclassified Cargo license for ${name}@${version}`);
  const sections = licenseIds.map((id) => ({ id, source: textFor(id) }));
  const text = Buffer.from([`Package: ${name}@${version}`, `Declared SPDX expression: ${pkg.license}`, ...sections.flatMap(({ id, source }) => [``, `===== ${id} =====`, `Source: ${source.source_path}`, source.text.toString("utf8").trimEnd()]), ""].join("\n"));
  const outputName = `${name.replaceAll(/[^A-Za-z0-9._-]/g, "_")}-${version}.LICENSE.txt`; writeFileSync(join(outputDir, outputName), text);
  return { name, version, license: pkg.license, source: pkg.source ?? "workspace", bundled_text: `resources/licenses/${outputName}`, text_sha256: createHash("sha256").update(text).digest("hex"), covers: sections.map(({ id, source }) => ({ spdx: id, source_path: source.source_path, source_sha256: createHash("sha256").update(source.text).digest("hex") })) };
});
const output = { schema: "TauriRustLicenseInventoryV3", generated_from: "apps/desktop/src-tauri/Cargo.lock", packages: entries, canonical_texts: [...verifiedTexts.entries()].map(([spdx, source]) => ({ spdx, source_path: source.source_path, text_sha256: createHash("sha256").update(source.text).digest("hex") })) };
writeFileSync(join(root, "docs/source/tauri-rust-license-inventory.json"), `${JSON.stringify(output, null, 2)}\n`);
console.log(`generated Rust/Tauri license inventory with bundled texts for ${entries.length} locked packages`);
