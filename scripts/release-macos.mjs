import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, stdio: "inherit", ...options });
const sidecar = join(root, "artifacts/connectd-macos-arm64");
const app = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
const appSidecar = join(app, "Contents/MacOS/connectd");
const npm = join(root, "artifacts/enclavis-connect-0.1.0-c0.0.tgz");
const zip = join(root, "artifacts/Enclavis-Connect-0.1.0-c0.0-macos-arm64.zip");
const entitlements = join(root, "apps/desktop/src-tauri/entitlements.plist");
const hashBytes = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hashPath = (path) => {
  const stat = lstatSync(path);
  if (stat.isFile()) return hashBytes(readFileSync(path));
  const hash = createHash("sha256");
  for (const name of readdirSync(path).sort()) hash.update(name).update(hashPath(join(path, name)));
  return hash.digest("hex");
};
const identity = process.env.DEVELOPER_ID_APPLICATION;
const notaryProfile = process.env.NOTARYTOOL_PROFILE;
const appleCredentials = process.env.APPLE_ID && process.env.APPLE_TEAM_ID && process.env.APPLE_APP_PASSWORD;
if (!identity) throw new Error("C0 production release blocked: DEVELOPER_ID_APPLICATION is required; ad-hoc signing is never accepted");
if (!notaryProfile && !appleCredentials) throw new Error("C0 production release blocked: NOTARYTOOL_PROFILE or APPLE_ID/APPLE_TEAM_ID/APPLE_APP_PASSWORD is required");
run("pnpm", ["run", "package:daemon"]);
if (!existsSync(sidecar)) throw new Error("canonical SEA sidecar was not produced");
run("codesign", ["--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", identity, sidecar]);
const sidecarDetails = spawnSync("codesign", ["-d", "--entitlements", "-", sidecar], { encoding: "utf8" });
if (/get-task-allow/i.test(`${sidecarDetails.stdout ?? ""}${sidecarDetails.stderr ?? ""}`)) throw new Error("refusing SEA entitlements containing get-task-allow");
run("codesign", ["--verify", "--strict", "--verbose=2", sidecar]);
copyFileSync(sidecar, join(root, "packages/connect/dist/runtime/connectd-macos-arm64"));
run("pnpm", ["--filter", "@enclavis/connect", "pack", "--pack-destination", "artifacts"]);
run("pnpm", ["--filter", "@enclavis/desktop", "build"]);
if (!existsSync(app) || !existsSync(appSidecar) || !existsSync(npm)) throw new Error("release build did not produce app, npm and sidecar artifacts");
if (hashPath(appSidecar) !== hashPath(sidecar)) throw new Error("release order violated: embedded Desktop sidecar differs from signed canonical SEA");
const npmSidecar = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/connectd-macos-arm64"]);
if (hashBytes(npmSidecar) !== hashPath(sidecar)) throw new Error("release order violated: npm sidecar differs from signed canonical SEA");
run("codesign", ["--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", identity, app]);
run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
run("spctl", ["--assess", "--type", "execute", "--verbose", app]);
rmSync(zip, { force: true });
run("ditto", ["-c", "-k", "--keepParent", app, zip]);
const submitArgs = ["notarytool", "submit", zip, "--wait"];
if (notaryProfile) submitArgs.push("--keychain-profile", notaryProfile); else submitArgs.push("--apple-id", process.env.APPLE_ID, "--team-id", process.env.APPLE_TEAM_ID, "--password", process.env.APPLE_APP_PASSWORD);
run("xcrun", submitArgs);
run("xcrun", ["stapler", "staple", app]);
run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
run("xcrun", ["stapler", "validate", app]);
const artifacts = [
  { name: "connectd-macos-arm64", relative_path: "artifacts/connectd-macos-arm64", sha256: hashPath(sidecar) },
  { name: "enclavis-connect-0.1.0-c0.0.tgz", relative_path: `artifacts/${npm.split("/").at(-1)}`, sha256: hashPath(npm) },
  { name: "Enclavis Connect.app", relative_path: "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app", sha256: hashPath(app) },
  { name: "Enclavis Connect macOS arm64 ZIP", relative_path: "artifacts/Enclavis-Connect-0.1.0-c0.0-macos-arm64.zip", sha256: hashPath(zip) },
];
writeFileSync(join(root, "artifacts/release-inventory.json"), `${JSON.stringify({ schema: "ReleaseArtifactInventoryV1", artifacts }, null, 2)}\n`);
console.log(JSON.stringify({ schema: "MacOSProductionReleaseV1", artifacts }, null, 2));
