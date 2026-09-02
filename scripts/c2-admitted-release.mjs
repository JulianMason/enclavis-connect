import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readInventory } from "./c1-live-state.mjs";

const integrationRoot = new URL("..", import.meta.url).pathname;
const string = (value) => Object.prototype.toString.call(value) === "[object String]";
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Resolve the only release identity allowed into an orchestrated C2 child. */
export const resolveC2AdmittedRelease = (environment = process.env, overrides = {}) => {
  const orchestrated = environment.C2_LIVE_C2_ARTIFACT_ROOT !== undefined || environment.C2_LIVE_C2_INVENTORY_PATH !== undefined;
  const artifactRoot = resolve(orchestrated ? environment.C2_LIVE_C2_ARTIFACT_ROOT : overrides.artifactRoot ?? environment.C2_LIVE_C2_ARTIFACT_ROOT ?? integrationRoot);
  const inventoryPath = resolve(orchestrated ? environment.C2_LIVE_C2_INVENTORY_PATH : overrides.inventoryPath ?? environment.C2_LIVE_C2_INVENTORY_PATH ?? join(artifactRoot, "artifacts", "release-inventory.json"));
  const daemonBinary = resolve(orchestrated ? join(artifactRoot, "artifacts", "connectd-macos-arm64") : overrides.daemonBinary ?? join(artifactRoot, "artifacts", "connectd-macos-arm64"));
  const inventory = readInventory(inventoryPath);
  const currentCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: integrationRoot, encoding: "utf8" }).trim();
  assert(inventory.source_commit === currentCommit, "C2 child release inventory is not current");
  if (orchestrated) {
    assert(string(environment.C2_LIVE_ADMITTED_COMMIT_SHA) && inventory.source_commit === environment.C2_LIVE_ADMITTED_COMMIT_SHA, "C2 child release commit is not admitted");
    assert(string(environment.C2_LIVE_ADMITTED_C2_ARTIFACT_SET_SHA256) && inventory.artifact_set_sha256 === environment.C2_LIVE_ADMITTED_C2_ARTIFACT_SET_SHA256, "C2 child release artifact set is not admitted");
    assert(string(environment.C2_LIVE_ADMITTED_C2_DAEMON_SHA256) && inventory.daemon_sidecar_sha256 === environment.C2_LIVE_ADMITTED_C2_DAEMON_SHA256, "C2 child daemon hash is not admitted");
  }
  assert(existsSync(daemonBinary) && lstatSync(daemonBinary).isFile() && !lstatSync(daemonBinary).isSymbolicLink(), "C2 child daemon binary is unavailable");
  assert(sha256(daemonBinary) === inventory.daemon_sidecar_sha256, "C2 child daemon binary is not inventory-bound");
  return { artifactRoot, inventoryPath, daemonBinary, inventory };
};
