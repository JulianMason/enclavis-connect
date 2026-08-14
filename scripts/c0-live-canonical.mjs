import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

const compareBytes = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const fallbackStable = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(fallbackStable).join(",")}]`;
  return `{${Object.keys(value).sort(compareBytes).map((key) => `${JSON.stringify(key)}:${fallbackStable(value[key])}`).join(",")}}`;
};

/**
 * C0 evidence uses the byte representation emitted by macOS plutil: UTF-8,
 * recursively byte-sorted object keys, preserved array order, and plutil's
 * stable formatting. The fallback exists only for schema/unit tests on hosts
 * without macOS tooling; acceptance hosts must use plutil.
 */
export const canonicalJsonBytes = (value) => {
  const result = spawnSync("plutil", ["-convert", "json", "-r", "-o", "-", "-"], { input: JSON.stringify(value), encoding: "utf8" });
  if (result.status === 0 && result.stdout) return Buffer.from(result.stdout);
  return Buffer.from(fallbackStable(value));
};

export const canonicalDigest = (value) => createHash("sha256").update(canonicalJsonBytes(value)).digest("hex");

export const canonicalInventoryValue = (inventory) => ({
  schema: inventory.schema,
  platform: inventory.platform,
  source_commit: inventory.source_commit,
  artifacts: [...inventory.artifacts]
    .map(({ name, relative_path, sha256 }) => ({ name, relative_path, sha256 }))
    .sort((a, b) => compareBytes(a.relative_path, b.relative_path)),
});

export const canonicalInventoryBytes = (inventory) => canonicalJsonBytes(canonicalInventoryValue(inventory));
export const artifactSetDigest = (inventory) => createHash("sha256").update(canonicalInventoryBytes(inventory)).digest("hex");
export { compareBytes };
