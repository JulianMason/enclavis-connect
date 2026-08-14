#!/usr/bin/env node
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const projectRoot = resolve(process.argv[2] ?? root);
const artifactRoot = join(projectRoot, "artifacts");
const output = resolve(process.argv[3] ?? join(artifactRoot, "collector-kit"));
const inventoryPath = join(artifactRoot, "release-inventory.json");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fileDigest = (path) => digest(readFileSync(path));
const compareBytes = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const canonicalInventory = (inventory) => `${JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, artifacts: [...inventory.artifacts].sort((a, b) => compareBytes(a.relative_path, b.relative_path)) }, null, 2)}\n`;
if (!existsSync(inventoryPath)) throw new Error("collector kit export requires an exact release inventory");
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
if (!/^[0-9a-f]{40}$/.test(inventory.source_commit ?? "")) throw new Error("collector kit export requires inventory.source_commit");
const artifacts = inventory.artifacts ?? [];
if (artifacts.length !== 2 || artifacts.filter((entry) => entry.relative_path.endsWith(".zip")).length !== 1 || artifacts.filter((entry) => entry.relative_path.endsWith(".tgz")).length !== 1) throw new Error("collector kit export requires exactly one Desktop ZIP and one npm tarball");
for (const artifact of artifacts) {
  const path = join(artifactRoot, artifact.relative_path);
  if (!existsSync(path) || !lstatSync(path).isFile() || fileDigest(path) !== artifact.sha256) throw new Error(`collector kit export found changed or missing artifact ${artifact.relative_path}`);
}
const artifactSet = digest(Buffer.from(canonicalInventory(inventory)));
if (output !== join(artifactRoot, "collector-kit")) throw new Error("collector kit output is fixed to artifacts/collector-kit");
if (existsSync(output)) rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true, mode: 0o700 });
const sources = [
  [join(root, "scripts/live-proof-c0.mjs"), "live-proof-c0.mjs"],
  [join(root, "scripts/live-proof-c0-desktop.zsh"), "live-proof-c0-desktop.zsh"],
  [join(root, "scripts/validate-live-proof.mjs"), "validate-live-proof.mjs"],
  [join(root, "docs/live-proof/schema/live-proof-v1.schema.json"), "live-proof-v1.schema.json"],
  [join(root, "docs/live-proof/schema/c0-leg-observation-v1.schema.json"), "c0-leg-observation-v1.schema.json"],
];
const files = [];
for (const [source, name] of sources) {
  if (!existsSync(source) || !lstatSync(source).isFile()) throw new Error(`collector kit source is missing: ${relative(root, source)}`);
  const target = join(output, name); cpSync(source, target); files.push({ path: name, sha256: fileDigest(target) });
}
files.sort((a, b) => compareBytes(a.path, b.path));
const base = { schema: "C0CollectorKitV1", source_commit: inventory.source_commit, artifact_set_sha256: artifactSet, files };
const kit = { ...base, kit_sha256: digest(Buffer.from(JSON.stringify(base) + "\n")) };
writeFileSync(join(output, "collector-kit.json"), `${JSON.stringify(kit, null, 2)}\n`, { flag: "wx" });
console.log(JSON.stringify({ output, source_commit: kit.source_commit, artifact_set_sha256: artifactSet, kit_sha256: kit.kit_sha256, files }, null, 2));
