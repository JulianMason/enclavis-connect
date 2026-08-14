import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const app = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
const daemon = join(root, "artifacts/connectd-macos-arm64");
const inventoryPath = join(root, "artifacts/release-inventory.json");
if (!existsSync(app) || !existsSync(daemon) || !existsSync(inventoryPath)) throw new Error("Desktop artifact inspection requires the packaged app, daemon and preview inventory");
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const dmg = join(root, inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg"))?.relative_path ?? "");
if (!existsSync(dmg)) throw new Error("preview inventory DMG is missing");
const hashPath = (path) => {
  const stat = lstatSync(path);
  if (stat.isFile()) return createHash("sha256").update(readFileSync(path)).digest("hex");
  const hash = createHash("sha256");
  for (const name of readdirSync(path).sort()) { const child = join(path, name); hash.update(name); hash.update(hashPath(child)); }
  return hash.digest("hex");
};
const sidecar = join(app, "Contents/MacOS/connectd");
if (!existsSync(sidecar)) throw new Error("Desktop app does not contain the packaged connectd external binary at the expected host path");
for (const required of ["LICENSE", "NODE_RUNTIME_LICENSE", "THIRD_PARTY_NOTICES", "resources/licenses"]) if (!existsSync(join(app, "Contents/Resources", required))) throw new Error(`Desktop distribution is missing ${required}`);
if (readFileSync(join(app, "Contents/Resources/LICENSE"), "utf8") !== readFileSync(join(root, "LICENSE"), "utf8")) throw new Error("Desktop Enclavis MIT license bytes differ from repository license");
const runtimePin = JSON.parse(readFileSync(join(root, "sources/runtime-pins.json"), "utf8")).node;
if (createHash("sha256").update(readFileSync(join(app, "Contents/Resources/NODE_RUNTIME_LICENSE"))).digest("hex") !== runtimePin.license_sha256) throw new Error("Desktop Node runtime LICENSE does not match the verified runtime pin");
const rustInventory = JSON.parse(readFileSync(join(root, "docs/source/tauri-rust-license-inventory.json"), "utf8"));
if (rustInventory.schema !== "TauriRustLicenseInventoryV4" || !rustInventory.packages.length) throw new Error("Rust/Tauri license inventory is missing or stale");
for (const entry of rustInventory.packages) {
  const licensePath = join(app, "Contents/Resources", entry.bundled_text);
  if (!existsSync(licensePath)) throw new Error(`Desktop distribution is missing bundled terms for ${entry.name}@${entry.version}`);
  const text = readFileSync(licensePath, "utf8");
  if (/^SPDX expression:/m.test(text) || !text.includes(`Package: ${entry.name}@${entry.version}`) || !text.includes(`Declared SPDX expression: ${entry.license}`) || text.length < 300) throw new Error(`Desktop distribution contains placeholder licence text for ${entry.name}@${entry.version}`);
  if (createHash("sha256").update(text).digest("hex") !== entry.text_sha256) throw new Error(`Desktop licence text digest mismatch for ${entry.name}@${entry.version}`);
}
if (readdirSync(join(app, "Contents/Resources/resources/licenses")).length !== rustInventory.packages.length) throw new Error("Desktop Rust/Tauri license text count differs from lockfile inventory");
const daemonHash = hashPath(daemon);
const sidecarHash = hashPath(sidecar);
if (daemonHash !== sidecarHash) throw new Error(`Desktop sidecar hash ${sidecarHash} differs from daemon ${daemonHash}`);
if (createHash("sha256").update(readFileSync(dmg)).digest("hex") !== inventory.artifacts.find((entry) => entry.relative_path.endsWith(".dmg")).sha256) throw new Error("DMG digest differs from preview inventory");
const uiDigest = createHash("sha256").update(["index.html", "app.js", "styles.css"].map((name) => `${name}\0${readFileSync(join(root, "apps/desktop/src", name), "utf8")}`).join("\0")).digest("hex");
if (inventory.ui_build_sha256 !== uiDigest) throw new Error("preview inventory UI digest differs from the shared UI source");
const signatureProbe = spawnSync("codesign", ["-dv", app], { encoding: "utf8" });
const appSignature = `${signatureProbe.stdout ?? ""}${signatureProbe.stderr ?? ""}`;
const signature = signatureProbe.status !== 0 ? "invalid" : /Authority=Developer ID Application:/.test(appSignature) ? "Developer ID" : /adhoc/i.test(appSignature) ? "ad-hoc" : "unsigned";
console.log(JSON.stringify({ status: "desktop-artifact-inspection-pass", app, dmg, release_status: inventory.release_status, app_sha256: hashPath(app), dmg_sha256: createHash("sha256").update(readFileSync(dmg)).digest("hex"), daemon_sha256: daemonHash, sidecar_sha256: sidecarHash, ui_build_sha256: uiDigest, signature }));
