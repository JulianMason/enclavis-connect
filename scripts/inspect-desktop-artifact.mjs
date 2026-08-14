import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const app = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
const daemon = join(root, "artifacts/connectd-macos-arm64");
if (!existsSync(app) || !existsSync(daemon)) throw new Error("Desktop artifact inspection requires the packaged app and daemon");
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
if (readdirSync(join(app, "Contents/Resources/resources/licenses")).length < 1) throw new Error("Desktop distribution has no bundled Rust/Tauri license texts");
const daemonHash = hashPath(daemon);
const sidecarHash = hashPath(sidecar);
if (daemonHash !== sidecarHash) throw new Error(`Desktop sidecar hash ${sidecarHash} differs from daemon ${daemonHash}`);
const signatureProbe = spawnSync("codesign", ["-dv", app], { encoding: "utf8" });
const appSignature = `${signatureProbe.stdout ?? ""}${signatureProbe.stderr ?? ""}`;
console.log(JSON.stringify({ status: "desktop-artifact-inspection-pass", app, app_sha256: hashPath(app), daemon_sha256: daemonHash, sidecar_sha256: sidecarHash, signature: /adhoc/.test(appSignature) ? "ad-hoc" : "other" }));
