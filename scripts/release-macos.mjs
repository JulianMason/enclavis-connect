import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";

// This is the only production macOS release state machine. It intentionally has
// no ad-hoc or simulated branch: missing Apple credentials fail before mutation.
const root = new URL("..", import.meta.url).pathname;
const releaseEnv = { ...process.env, APPLE_SIGNING_IDENTITY: process.env.DEVELOPER_ID_APPLICATION ?? "", ENCLAVIS_CONNECT_SKIP_ADHOC: "1" };
const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, stdio: "inherit", env: releaseEnv, ...options });
const capture = (file, args) => spawnSync(file, args, { cwd: root, encoding: "utf8", env: releaseEnv });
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
const sourceCommit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
const requireFile = (path, description) => { if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`${description} is missing: ${path}`); };
const failIf = (condition, message) => { if (condition) throw new Error(message); };
const redact = (value) => String(value).replaceAll(root, "<repo>").replaceAll(notaryProfile ?? "", "<keychain-profile>");
const verificationOutputs = [];
const recordTool = (file, args, label) => {
  const result = capture(file, args);
  const text = `$ ${redact(file)} ${redact(args.join(" "))}\n${redact(result.stdout ?? "")}\n${redact(result.stderr ?? "")}`;
  const outputPath = join(root, `artifacts/release-verification/${label}.txt`);
  mkdirSync(join(root, "artifacts/release-verification"), { recursive: true }); writeFileSync(outputPath, text);
  verificationOutputs.push({ command: `${redact(file)} ${redact(args.join(" "))}`, output_path: `artifacts/release-verification/${label}.txt`, output_sha256: hashBytes(text), status: result.status === 0 ? "pass" : "fail" });
  failIf(result.status !== 0, `${file} ${args.join(" ")} failed`);
  return result;
};
const verifySignature = (path, label, requireRuntime = false) => {
  const result = capture("codesign", ["-d", "--verbose=4", "--entitlements", "-", path]);
  const text = `${redact(result.stdout ?? "")}\n${redact(result.stderr ?? "")}`;
  failIf(result.status !== 0 || !text.includes(`Authority=${identity}`) || !/Timestamp=(?!none\b).+/.test(text) || (requireRuntime && !/flags=.*runtime/.test(text)) || /com\.apple\.security\.get-task-allow\s*=\s*true/i.test(text), `${label} is not signed by the exact Developer ID identity with a secure timestamp, required runtime flag, and safe entitlements`);
  const outputPath = join(root, `artifacts/release-verification/${label.replaceAll(/[^A-Za-z0-9._-]/g, "-")}.txt`); mkdirSync(join(root, "artifacts/release-verification"), { recursive: true }); const output = `$ codesign -d --verbose=4 --entitlements - ${redact(path)}\n${text}`; writeFileSync(outputPath, output); verificationOutputs.push({ command: `codesign -d --verbose=4 --entitlements - ${redact(path)}`, output_path: `artifacts/release-verification/${outputPath.split("/").at(-1)}`, output_sha256: hashBytes(output), status: "pass" });
};

if (!identity || !/^Developer ID Application: .+\([A-Z0-9]+\)$/.test(identity)) throw new Error("C0 production release blocked: DEVELOPER_ID_APPLICATION must be an exact Developer ID Application identity");
if (!notaryProfile) throw new Error("C0 production release blocked: NOTARYTOOL_PROFILE keychain profile is required");
const availableIdentities = capture("security", ["find-identity", "-v", "-p", "codesigning"]);
failIf(availableIdentities.status !== 0 || !availableIdentities.stdout.includes(`\"${identity}\"`), "C0 production release blocked: the exact Developer ID Application identity is not available in the keychain");
for (const tool of ["codesign", "security", "xcrun", "spctl", "ditto", "pnpm"]) {
  const available = capture("which", [tool]);
  failIf(available.status !== 0, `C0 production release blocked: required tool ${tool} is unavailable`);
}
failIf(!/^[0-9a-f]{40}$/.test(sourceCommit), "release source commit is unavailable");
failIf(spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout.trim() !== "", "release requires a clean source checkout");
for (const target of [sidecar, npm, zip, join(root, "artifacts/release-inventory.json"), join(root, "artifacts/notarytool-result.json"), join(root, "artifacts/notarytool-log.json"), join(root, "artifacts/live-proof-release-verification.json")]) if (existsSync(target) && !lstatSync(target).isFile()) throw new Error(`release output target is not a regular file: ${target}`);
requireFile(entitlements, "release entitlements");
run("plutil", ["-lint", entitlements]);
const entitlementValue = capture("plutil", ["-extract", "com.apple.security.get-task-allow", "raw", "-o", "-", entitlements]);
failIf(entitlementValue.status === 0 && /^true$/i.test((entitlementValue.stdout ?? "").trim()), "release entitlements must not enable get-task-allow");

rmSync(join(root, "artifacts/release-verification"), { recursive: true, force: true });
for (const stale of [sidecar, npm, zip, join(root, "artifacts/release-inventory.json"), join(root, "artifacts/notarytool-result.json"), join(root, "artifacts/notarytool-log.json"), join(root, "artifacts/live-proof-release-verification.json")]) rmSync(stale, { force: true });

run("pnpm", ["run", "package:daemon"]);
requireFile(sidecar, "canonical SEA sidecar");
// Tauri is the sole nested-code signing owner. The sidecar is deliberately
// unsigned/ad-hoc staging input until Tauri's configured traversal runs.

// The signed SEA is the canonical byte sequence. Every later package receives a copy.
const runtimeInput = join(root, "packages/connect/dist/runtime/connectd-macos-arm64");
mkdirSync(join(root, "packages/connect/dist/runtime"), { recursive: true });
copyFileSync(sidecar, runtimeInput);
run("pnpm", ["--filter", "@enclavis/desktop", "build"]);
requireFile(appSidecar, "Tauri external sidecar");
verifySignature(appSidecar, "sea", true);
recordTool("codesign", ["--verify", "--strict", "--verbose=2", appSidecar], "codesign-verify-sea");
// The signed sidecar inside the final Tauri app is the canonical release
// byte sequence. All other distributions receive this exact copy.
copyFileSync(appSidecar, sidecar);
copyFileSync(appSidecar, runtimeInput);
run("pnpm", ["--filter", "@enclavis/connect", "pack", "--pack-destination", "artifacts"]);
requireFile(npm, "npm release tarball");
const npmSidecar = execFileSync("tar", ["-xOf", npm, "package/dist/runtime/connectd-macos-arm64"]);
failIf(hashBytes(npmSidecar) !== hashFile(appSidecar), "signed Tauri sidecar bytes differ from the npm runtime copy");

// Tauri owns the single nested-code signing traversal. This state machine only verifies it.
verifySignature(app, "app", true);
recordTool("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], "codesign-verify-app");

const staging = mkdtempSync(join(root, "artifacts/.notary-") );
const notaryZip = join(staging, "Enclavis-Connect-notary.zip");
try {
  run("ditto", ["-c", "-k", "--keepParent", app, notaryZip]);
  const args = ["notarytool", "submit", notaryZip, "--wait", "--output-format", "json", "--keychain-profile", notaryProfile];
  const result = capture("xcrun", args);
  const output = redact(result.stdout ?? "");
  writeFileSync(join(root, "artifacts/notarytool-result.json"), output);
  verificationOutputs.push({ command: redact(`xcrun ${args.join(" ")}`), output_path: "artifacts/notarytool-result.json", output_sha256: hashBytes(output), status: result.status === 0 ? "pass" : "fail" });
  failIf(result.status !== 0, "Apple notarization command failed");
  let submission;
  try { submission = JSON.parse(result.stdout ?? ""); } catch { throw new Error("notarytool Accepted result was not valid JSON"); }
  failIf(submission.status !== "Accepted", "Apple notarization did not return an explicit Accepted result");
  const submissionId = submission.id ?? submission.submissionId;
  failIf(typeof submissionId !== "string" || submissionId.length < 8, "notarytool Accepted result did not include a submission id");
  const logArgs = ["notarytool", "log", submissionId, "--output-format", "json", "--keychain-profile", notaryProfile];
  const logResult = capture("xcrun", logArgs); const logOutput = redact(logResult.stdout ?? ""); writeFileSync(join(root, "artifacts/notarytool-log.json"), logOutput); verificationOutputs.push({ command: redact(`xcrun ${logArgs.join(" ")}`), output_path: "artifacts/notarytool-log.json", output_sha256: hashBytes(logOutput), status: logResult.status === 0 ? "pass" : "fail" });
  failIf(logResult.status !== 0, "notarytool log retrieval failed");
  let notaryLog; try { notaryLog = JSON.parse(logResult.stdout ?? ""); } catch { throw new Error("notarytool log was not valid JSON"); }
  const issues = Array.isArray(notaryLog.issues) ? notaryLog.issues : [];
  failIf(issues.some((issue) => String(issue.severity ?? "").toLowerCase() === "error"), "notarytool log contains error-severity issues");
  recordTool("xcrun", ["stapler", "staple", app], "stapler-staple");
  recordTool("xcrun", ["stapler", "validate", app], "stapler-validate");
  recordTool("spctl", ["--assess", "--type", "execute", "--verbose", app], "gatekeeper-app");
  // The public ZIP is created only after stapling, then verified from extraction.
  run("ditto", ["-c", "-k", "--keepParent", app, zip]);
  const extracted = mkdtempSync(join(root, "artifacts/.verify-") );
  try {
    run("ditto", ["-x", "-k", zip, extracted]);
    const extractedApp = join(extracted, "Enclavis Connect.app");
    const extractedSidecar = join(extractedApp, "Contents/MacOS/connectd");
    failIf(hashFile(extractedSidecar) !== hashFile(sidecar), "post-staple extracted sidecar differs from the signed canonical SEA");
    verifySignature(extractedSidecar, "extracted-sea", true);
    verifySignature(extractedApp, "extracted-app", true);
    recordTool("codesign", ["--verify", "--deep", "--strict", "--verbose=2", extractedApp], "codesign-verify-extracted-app");
    recordTool("xcrun", ["stapler", "validate", extractedApp], "stapler-validate-extracted");
    recordTool("spctl", ["--assess", "--type", "execute", "--verbose", extractedApp], "gatekeeper-extracted");
  } finally { rmSync(extracted, { recursive: true, force: true }); }
} finally { rmSync(staging, { recursive: true, force: true }); }

const artifacts = [
  { name: "Enclavis Connect macOS arm64 ZIP", relative_path: "artifacts/Enclavis-Connect-0.1.0-c0.0-macos-arm64.zip", sha256: hashFile(zip) },
  { name: "enclavis-connect-0.1.0-c0.0.tgz", relative_path: `artifacts/${npm.split("/").at(-1)}`, sha256: hashFile(npm) },
];
const inventory = { schema: "ReleaseArtifactInventoryV1", platform: "darwin-arm64", source_commit: sourceCommit, artifacts };
writeFileSync(join(root, "artifacts/release-inventory.json"), `${JSON.stringify(inventory, null, 2)}\n`);
const releaseVerification = { schema: "ReleaseVerificationV1", identity, source_commit: sourceCommit, commands: verificationOutputs, outcomes: { codesign: "pass", hardened_runtime: "pass", timestamp: "pass", notarization: "pass", stapler: "pass", gatekeeper: "pass" }, sidecar_sha256: hashFile(sidecar), zip_sha256: hashFile(zip), npm_sha256: hashFile(npm) };
writeFileSync(join(root, "artifacts/live-proof-release-verification.json"), `${JSON.stringify(releaseVerification, null, 2)}\n`);
console.log(JSON.stringify({ schema: "MacOSProductionReleaseV1", artifacts }, null, 2));
