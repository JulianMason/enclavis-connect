/**
 * Bind a future C2-LIVE journey to physical C1 and C2 release artifacts.
 *
 * This is deliberately only the admission gate.  It does not install, start,
 * or upgrade either release; it refuses to let a later runner substitute a
 * rebuilt C1 checkout for the accepted C1 bytes.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { digest, inventoryArtifactPath, readInventory } from "./c1-live-state.mjs";

const root = new URL("..", import.meta.url).pathname;
const assert = (condition, message) => { if (!condition) throw new Error(`C2-LIVE upgrade preflight ${message}`); };
const argument = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const json = (path, label) => {
  assert(existsSync(path) && lstatSync(path).isFile(), `${label} is missing`);
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error(`C2-LIVE upgrade preflight ${label} is not JSON`); }
};

export const validateAcceptedC1 = ({ proofRoot, artifactRoot, exec = execFileSync }) => {
  const sourceRoot = resolve(artifactRoot); const docsRoot = resolve(proofRoot, "..", "..");
  exec(process.execPath, [join(sourceRoot, "scripts", "validate-live-proof.mjs"), docsRoot, "--milestone", "C1-LIVE", "--require-pass", "--bundle-root", proofRoot, "--artifact-root", sourceRoot], { cwd: sourceRoot, stdio: "pipe" });
};

const verifiedArtifacts = ({ artifactRoot, inventory, label }) => {
  const rootPath = resolve(artifactRoot);
  assert(existsSync(join(rootPath, "artifacts")), `${label} artifact root has no artifacts directory`);
  const npm = inventoryArtifactPath({ root: rootPath, inventory, suffix: ".tgz" });
  const dmg = inventoryArtifactPath({ root: rootPath, inventory, suffix: ".dmg" });
  return { source_commit: inventory.source_commit, npm_sha256: npm.entry.sha256, dmg_sha256: dmg.entry.sha256, daemon_sidecar_sha256: inventory.daemon_sidecar_sha256, ui_build_sha256: inventory.ui_build_sha256, artifact_set_sha256: inventory.artifact_set_sha256 };
};

/** Validate the only two release inventories permitted to enter C2-LIVE. */
export const verifyC2UpgradePreflight = ({ c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot, validateC1 = validateAcceptedC1, currentCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim() }) => {
  const proofRoot = resolve(c1ProofRoot); const c1Root = resolve(c1ArtifactRoot); const c2Root = resolve(c2ArtifactRoot);
  const c1Manifest = json(join(proofRoot, "manifest.json"), "accepted C1 manifest");
  const c1Inventory = readInventory(join(proofRoot, "artifact_inventory.json"));
  assert(c1Manifest.schema === "LiveProofC1V1" && c1Manifest.milestone === "C1-LIVE" && c1Manifest.verdict === "pass", "predecessor is not an accepted C1-LIVE bundle");
  assert(c1Manifest.artifact_set_sha256 === c1Inventory.artifact_set_sha256, "accepted C1 manifest and inventory disagree");
  const c1 = verifiedArtifacts({ artifactRoot: c1Root, inventory: c1Inventory, label: "accepted C1" });
  validateC1({ proofRoot, artifactRoot: c1Root });
  const c2Inventory = readInventory(resolve(c2InventoryPath));
  assert(c2Inventory.source_commit === currentCommit, "C2 inventory was not built from the current source commit");
  assert(c1Inventory.artifact_set_sha256 !== c2Inventory.artifact_set_sha256, "C1 and C2 artifact sets must be distinct");
  const c2 = verifiedArtifacts({ artifactRoot: c2Root, inventory: c2Inventory, label: "C2 candidate" });
  return { schema: "C2UpgradePreflightV1", c1, c2 };
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const c1ProofRoot = argument("--c1-proof-root"); const c1ArtifactRoot = argument("--c1-artifact-root"); const c2InventoryPath = argument("--c2-inventory") ?? join(root, "artifacts", "release-inventory.json"); const c2ArtifactRoot = argument("--c2-artifact-root") ?? root;
  if (!c1ProofRoot || !c1ArtifactRoot) throw new Error("C2-LIVE upgrade preflight requires --c1-proof-root <accepted-bundle> and --c1-artifact-root <artifact-root>");
  console.log(JSON.stringify(verifyC2UpgradePreflight({ c1ProofRoot, c1ArtifactRoot, c2InventoryPath, c2ArtifactRoot })));
}
