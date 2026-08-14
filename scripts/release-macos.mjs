import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";

// This is the only production macOS release state machine. It intentionally has
// no ad-hoc or simulated branch: missing Apple credentials fail before mutation.
const root = new URL("..", import.meta.url).pathname;
const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, stdio: "inherit", ...options });
const capture = (file, args) => spawnSync(file, args, { cwd: root, encoding: "utf8" });
const sidecar = join(root, "artifacts/connectd-macos-arm64");
const app = join(root, "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app");
const appSidecar = join(app, "Contents/MacOS/connectd");
const npm = join(root, "artifacts/enclavis-connect-0.1.0-c0.0.tgz");
const zip = join(root, "artifacts/Enclavis-Connect-0.1.0-c0.0-macos-arm64.zip");
const entitlements = join(root, "apps/desktop/src-tauri/entitlements.plist");
const hashBytes = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hashFile = (path) => hashBytes(readFileSync(path));
const identity = process.env.DEVELOPER_ID_APPLICATION;
const notaryProfile = process.env.NOTARYTOOL_PROFILE;
const appleCredentials = process.env.APPLE_ID && process.env.APPLE_TEAM_ID && process.env.APPLE_APP_PASSWORD;
const requireFile = (path, description) => { if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`${description} is missing: ${path}`); };
const failIf = (condition, message) => { if (condition) throw new Error(message); };

if (!identity || !/^Developer ID Application: .+\([A-Z0-9]+\)$/.test(identity)) throw new Error("C0 production release blocked: DEVELOPER_ID_APPLICATION must be an exact Developer ID Application identity");
if (!notaryProfile && !appleCredentials) throw new Error("C0 production release blocked: NOTARYTOOL_PROFILE or APPLE_ID/APPLE_TEAM_ID/APPLE_APP_PASSWORD is required");
requireFile(entitlements, "release entitlements");
run("plutil", ["-lint", entitlements]);
const entitlementValue = capture("plutil", ["-extract", "com.apple.security.get-task-allow", "raw", "-o", "-", entitlements]);
failIf(entitlementValue.status === 0 && /^true$/i.test((entitlementValue.stdout ?? "").trim()), "release entitlements must not enable get-task-allow");

run("pnpm", ["run", "package:daemon"]);
requireFile(sidecar, "canonical SEA sidecar");
run("codesign", ["--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", identity, sidecar]);
const seaDetails = capture("codesign", ["-d", "--verbose=4", "--entitlements", "-", sidecar]);
const seaText = `${seaDetails.stdout ?? ""}\n${seaDetails.stderr ?? ""}`;
failIf(seaDetails.status !== 0 || !/Authority=Developer ID Application:/.test(seaText) || !/Timestamp=/.test(seaText) || !/flags=0x10000\(runtime\)/.test(seaText) || /com\.apple\.security\.get-task-allow\s*=\s*true/i.test(seaText), "signed SEA is not Developer ID, timestamped, hardened, or has forbidden entitlements");
run("codesign", ["--verify", "--strict", "--verbose=2", sidecar]);

// The signed SEA is the canonical byte sequence. Every later package receives a copy.
const runtimeInput = join(root, "packages/connect/dist/runtime/connectd-macos-arm64");
mkdirSync(join(root, "packages/connect/dist/runtime"), { recursive: true });
copyFileSync(sidecar, runtimeInput);
run("pnpm", ["--filter", "@enclavis/connect", "pack", "--pack-destination", "artifacts"]);
run("pnpm", ["--filter", "@enclavis/desktop", "build"]);
requireFile(npm, "npm release tarball");
requireFile(appSidecar, "Tauri external sidecar");
const npmSidecar = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/connectd-macos-arm64"]);
failIf(hashFile(sidecar) !== hashFile(appSidecar) || hashBytes(npmSidecar) !== hashFile(sidecar), "signed SEA bytes differ across canonical, npm and Tauri copies");

// Nested code is already signed. Only the outer app is signed here; --deep is verification only.
run("codesign", ["--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", identity, app]);
const appDetails = capture("codesign", ["-d", "--verbose=4", "--entitlements", "-", app]);
const appText = `${appDetails.stdout ?? ""}\n${appDetails.stderr ?? ""}`;
failIf(appDetails.status !== 0 || !/Authority=Developer ID Application:/.test(appText) || !/Timestamp=/.test(appText) || /com\.apple\.security\.get-task-allow\s*=\s*true/i.test(appText), "signed app is not Developer ID, timestamped, or has forbidden entitlements");
run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);

const staging = mkdtempSync(join(root, "artifacts/.notary-") );
const notaryZip = join(staging, "Enclavis-Connect-notary.zip");
try {
  run("ditto", ["-c", "-k", "--keepParent", app, notaryZip]);
  const args = ["notarytool", "submit", notaryZip, "--wait", "--output-format", "json"];
  if (notaryProfile) args.push("--keychain-profile", notaryProfile); else args.push("--apple-id", process.env.APPLE_ID, "--team-id", process.env.APPLE_TEAM_ID, "--password", process.env.APPLE_APP_PASSWORD);
  const result = capture("xcrun", args);
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  writeFileSync(join(root, "artifacts/notarytool-result.json"), output);
  failIf(result.status !== 0 || !/"status"\s*:\s*"Accepted"/i.test(output), "Apple notarization did not return an explicit Accepted result");
  let submission;
  try { submission = JSON.parse(result.stdout ?? ""); } catch { throw new Error("notarytool Accepted result was not valid JSON"); }
  const submissionId = submission.id ?? submission.submissionId;
  failIf(typeof submissionId !== "string" || submissionId.length < 8, "notarytool Accepted result did not include a submission id");
  const logArgs = ["notarytool", "log", submissionId, "--output-format", "json"];
  if (notaryProfile) logArgs.push("--keychain-profile", notaryProfile); else logArgs.push("--apple-id", process.env.APPLE_ID, "--team-id", process.env.APPLE_TEAM_ID, "--password", process.env.APPLE_APP_PASSWORD);
  const logResult = capture("xcrun", logArgs); writeFileSync(join(root, "artifacts/notarytool-log.json"), `${logResult.stdout ?? ""}\n${logResult.stderr ?? ""}`);
  failIf(logResult.status !== 0, "notarytool log retrieval failed");
  run("xcrun", ["stapler", "staple", app]);
  run("xcrun", ["stapler", "validate", app]);
  run("spctl", ["--assess", "--type", "execute", "--verbose", app]);
  // The public ZIP is created only after stapling, then verified from extraction.
  run("ditto", ["-c", "-k", "--keepParent", app, zip]);
  const extracted = mkdtempSync(join(root, "artifacts/.verify-") );
  try {
    run("ditto", ["-x", "-k", zip, extracted]);
    const extractedApp = join(extracted, "Enclavis Connect.app");
    run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", extractedApp]);
    run("xcrun", ["stapler", "validate", extractedApp]);
    run("spctl", ["--assess", "--type", "execute", "--verbose", extractedApp]);
  } finally { rmSync(extracted, { recursive: true, force: true }); }
} finally { rmSync(staging, { recursive: true, force: true }); }

const artifacts = [
  { name: "Enclavis Connect macOS arm64 ZIP", relative_path: "artifacts/Enclavis-Connect-0.1.0-c0.0-macos-arm64.zip", sha256: hashFile(zip) },
  { name: "enclavis-connect-0.1.0-c0.0.tgz", relative_path: `artifacts/${npm.split("/").at(-1)}`, sha256: hashFile(npm) },
];
const inventory = { schema: "ReleaseArtifactInventoryV1", platform: "darwin-arm64", artifacts };
writeFileSync(join(root, "artifacts/release-inventory.json"), `${JSON.stringify(inventory, null, 2)}\n`);
console.log(JSON.stringify({ schema: "MacOSProductionReleaseV1", artifacts }, null, 2));
