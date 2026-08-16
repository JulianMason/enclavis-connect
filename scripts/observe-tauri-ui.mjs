import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOwnedCommand } from "./bounded-io.mjs";

const sourcePath = new URL("./tauri-native-observer.swift", import.meta.url).pathname;
let helperPath;

const validateScreenshotPath = (path, allowedRoot) => {
  const validated = typeof allowedRoot === "string" && allowedRoot.length > 0 && !allowedRoot.includes("..") && path.startsWith(`${allowedRoot}/`);
  const standalone = typeof path === "string" && path.startsWith("/tmp/enclavis-connect-c0-live-");
  if (typeof path !== "string" || (!validated && !standalone) || path.includes("..")) throw new Error("refusing an unvalidated Tauri screenshot path");
  return path;
};

const ensureHelper = async (temporaryRoot) => {
  if (helperPath && existsSync(helperPath)) return helperPath;
  if (typeof temporaryRoot !== "string" || !temporaryRoot.startsWith(`${tmpdir()}/enclavis-connect-c0-live-`)) throw new Error("refusing an unvalidated AppKit observer root");
  helperPath = join(temporaryRoot, "tauri-native-observer");
  await runOwnedCommand("swiftc", ["-O", "-framework", "AppKit", sourcePath, "-o", helperPath], { timeoutMs: 30_000, stdio: "ignore", label: "Tauri observer compilation" });
  return helperPath;
};

export const validateAppOwnedPng = ({ observation, expectedPath, bytes }) => {
  if (!observation || observation.schema !== "C0RenderedWindowV2") throw new Error("missing app-owned window observation");
  if (!Number.isInteger(observation.process_id) || observation.process_id <= 0) throw new Error("app-owned window observation has no process identity");
  if (observation.screenshot_path !== expectedPath) throw new Error("app-owned window observation path mismatch");
  if (bytes.length < 256 || !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("app-owned window observation is not a valid PNG");
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (observation.screenshot_bytes !== bytes.length || observation.screenshot_sha256 !== digest) throw new Error("app-owned window image metadata does not match the PNG");
  if (observation.content_non_blank !== true) throw new Error("app-owned window observation does not prove non-blank content");
  return { bytes: bytes.length, sha256: digest, contentNonBlank: observation.content_non_blank };
};

const readObservation = (observationPath) => {
  try { return JSON.parse(readFileSync(observationPath, "utf8")); } catch { return undefined; }
};

const hasCompleteProjection = (candidate) => typeof candidate?.title === "string"
  && typeof candidate?.indicator_state === "string"
  && typeof candidate?.rendered_text === "string"
  && typeof candidate?.indicator_color === "string"
  && Object.prototype.hasOwnProperty.call(candidate, "status_snapshot")
  && Number.isInteger(candidate?.refresh_count)
  && candidate.refresh_count > 0
  && typeof candidate?.ui_build_sha256 === "string"
  && /^[0-9a-f]{64}$/.test(candidate.ui_build_sha256);

const hasCompleteObservation = (candidate, path, processId) => {
  if (!candidate || !["C0RenderedWindowV2", "C0RenderedWindowErrorV2"].includes(candidate.schema)) return false;
  if (!Number.isInteger(candidate.process_id) || candidate.process_id !== processId || candidate.screenshot_path !== path || !hasCompleteProjection(candidate)) return false;
  if (candidate.schema === "C0RenderedWindowErrorV2") return typeof candidate.error === "string" && candidate.error.length > 0
    && candidate.screenshot_captured_at_refresh_count === null
    && candidate.screenshot_bytes === null
    && candidate.screenshot_sha256 === null
    && candidate.content_non_blank === null;
  return Number.isInteger(candidate.screenshot_captured_at_refresh_count)
    && Number.isInteger(candidate.screenshot_bytes)
    && candidate.screenshot_bytes > 0
    && typeof candidate.screenshot_sha256 === "string"
    && /^[0-9a-f]{64}$/.test(candidate.screenshot_sha256)
    && candidate.content_non_blank === true;
};

const sameObservation = (left, right) => left !== undefined && right !== undefined
  && left.process_id === right.process_id
  && left.refresh_count === right.refresh_count
  && left.screenshot_path === right.screenshot_path
  && left.screenshot_bytes === right.screenshot_bytes
  && left.screenshot_sha256 === right.screenshot_sha256
  && JSON.stringify(left) === JSON.stringify(right);

const native = async (installedApp, temporaryRoot, mode) => {
  if (typeof installedApp !== "string" || !installedApp.endsWith(".app") || installedApp.includes("..")) throw new Error("refusing an unvalidated installed Tauri app path");
  const output = await runOwnedCommand(await ensureHelper(temporaryRoot), [installedApp, mode], { encoding: "utf8", timeoutMs: 5_000, label: `Tauri native observation ${mode}` });
  return JSON.parse(output);
};

/**
 * The release WebKit remains deliberately non-inspectable: Safari settings and
 * Accessibility automation are not product acceptance dependencies. This
 * observer uses Launch Services/AppKit to activate the installed app, checks
 * the actual frontmost NSRunningApplication, then consumes the app-owned WKWebView snapshot.
 */
export const observeTauriUi = async (options = {}) => {
  if (Object.prototype.hasOwnProperty.call(options, "requireCurrentScreenshot")) throw new Error("screenshot generation matching cannot be disabled");
  const { screenshotPath, allowedRoot, expectedWindowTitle, expectedProcessId, expectedRefreshCount, activate = true, installedApp, temporaryRoot = allowedRoot, observationPath, activationTimeoutMs = 5_000, observationTimeoutMs = 5_000, nativeObserver = native } = options;
  const path = validateScreenshotPath(screenshotPath, allowedRoot);
  if (nativeObserver === native) await ensureHelper(temporaryRoot);
  const activationDeadline = Date.now() + activationTimeoutMs;
  let observed;
  while (Date.now() < activationDeadline) {
    observed = await nativeObserver(installedApp, temporaryRoot, activate ? "activate" : "inspect");
    if (!activate || observed.is_target_frontmost === true) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (activate && !observed?.is_target_frontmost) throw new Error(`installed Tauri app is not the frontmost Launch Services process: ${observed?.frontmost_name ?? "unknown"}`);
  if (expectedProcessId !== undefined && observed.target_pid !== expectedProcessId) throw new Error(`installed Tauri app process changed: expected ${expectedProcessId}, observed ${observed.target_pid ?? "unknown"}`);
  let observation;
  let latestError;
  let acceptedBytes;
  let contemporaneous;
  if (observationPath) {
    const observationDeadline = Date.now() + observationTimeoutMs;
    while (Date.now() < observationDeadline) {
      const processId = expectedProcessId ?? observed.target_pid;
      const candidate = readObservation(observationPath);
      if (!hasCompleteObservation(candidate, path, processId)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      if (candidate.schema === "C0RenderedWindowErrorV2") {
        latestError = candidate;
        if (expectedRefreshCount !== undefined && candidate.refresh_count > expectedRefreshCount) throw new Error(`installed Tauri app refresh count overshot expected ${expectedRefreshCount}: ${candidate.refresh_count}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      if (expectedRefreshCount !== undefined && candidate.refresh_count > expectedRefreshCount) throw new Error(`installed Tauri app refresh count overshot expected ${expectedRefreshCount}: ${candidate.refresh_count}`);
      if (expectedRefreshCount !== undefined && candidate.refresh_count !== expectedRefreshCount) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      if (candidate.screenshot_captured_at_refresh_count !== candidate.refresh_count) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      let bytes;
      try { bytes = readFileSync(path); } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      let image;
      try { image = validateAppOwnedPng({ observation: candidate, expectedPath: path, bytes }); } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      const reread = readObservation(observationPath);
      if (!sameObservation(candidate, reread)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      let rereadBytes;
      try { rereadBytes = readFileSync(path); } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      if (!rereadBytes.equals(bytes)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      const inspected = await nativeObserver(installedApp, temporaryRoot, "inspect");
      if (activate && !inspected.is_target_frontmost) throw new Error(`installed Tauri app lost frontmost focus before its app-owned capture was observed: ${inspected.frontmost_name ?? "unknown"}`);
      if (expectedProcessId !== undefined && inspected.target_pid !== expectedProcessId) throw new Error(`installed Tauri app process changed: expected ${expectedProcessId}, observed ${inspected.target_pid ?? "unknown"}`);
      const afterInspection = readObservation(observationPath);
      let afterInspectionBytes;
      try { afterInspectionBytes = readFileSync(path); } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      if (!sameObservation(candidate, afterInspection) || !afterInspectionBytes.equals(bytes)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      observation = candidate;
      acceptedBytes = bytes;
      contemporaneous = inspected;
      break;
    }
  }
  if (!observation) {
     if (latestError) throw new Error(`installed Tauri app snapshot failed: ${latestError.error || "unknown snapshot error"}`);
     throw new Error("installed Tauri app did not report an app-owned WKWebView snapshot");
  }
  if (expectedWindowTitle && !observation.title.includes(expectedWindowTitle)) throw new Error(`installed Tauri app did not report its app-owned rendered title: ${observation.title || "unknown"}`);
    if (observation.screenshot_path !== path || typeof observation.rendered_text !== "string" || typeof observation.indicator_color !== "string" || !/^[0-9a-f]{64}$/.test(observation.ui_build_sha256 ?? "")) throw new Error("installed Tauri app did not report its complete rendered projection and UI build digest");
   if (observation.indicator_state === "healthy" && (!observation.status_snapshot || observation.status_snapshot.product?.daemon?.status !== "healthy")) throw new Error("healthy Tauri observation has no healthy status snapshot");
   if (observation.indicator_state === "unavailable" && (observation.status_snapshot !== null || !observation.rendered_text.includes("Unavailable while connectd is stopped"))) throw new Error("unavailable Tauri observation has an invalid status snapshot or projection");
   if (!(["healthy", "unavailable"].includes(observation.indicator_state))) throw new Error("Tauri observation has an invalid indicator state");
   if (observation.screenshot_captured_at_refresh_count !== observation.refresh_count) throw new Error("installed Tauri screenshot generation does not match its rendered frame");
  const image = validateAppOwnedPng({ observation, expectedPath: path, bytes: acceptedBytes });
  return { application: contemporaneous.frontmost_name, frontmost: contemporaneous.frontmost_name, process_id: observation.process_id, refresh_count: observation.refresh_count, screenshot_captured_at_refresh_count: observation.screenshot_captured_at_refresh_count, window_title: observation.title, indicator_state: observation.indicator_state, rendered_text: observation.rendered_text, indicator_color: observation.indicator_color, status_snapshot: observation.status_snapshot, ui_build_sha256: observation.ui_build_sha256, screenshot_path: path, screenshot_bytes: image.bytes, screenshot_sha256: image.sha256, rendered: image.contentNonBlank, evidence_bytes: acceptedBytes, observer: "Launch Services + AppKit NSRunningApplication + app-owned WKWebView snapshot", inspectability: "not enabled", native_observation: contemporaneous };
};

export const activateTauriUi = (installedApp, temporaryRoot) => native(installedApp, temporaryRoot, "activate");

export const backgroundTauriUi = async (installedApp, temporaryRoot) => {
  await runOwnedCommand("open", ["-a", "/System/Library/CoreServices/Finder.app"], { stdio: "ignore", timeoutMs: 15_000, label: "Tauri observer background action" });
  const observed = await native(installedApp, temporaryRoot, "inspect");
  if (observed.is_target_frontmost) throw new Error("installed Tauri app remained frontmost after public Launch Services background action");
  return observed;
};

export const inspectTauriUi = (installedApp, temporaryRoot) => native(installedApp, temporaryRoot, "inspect");

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const screenshotPath = process.argv[2];
  const installedApp = process.argv[3];
  const allowedRoot = process.argv[4];
  console.log(JSON.stringify(await observeTauriUi({ screenshotPath, installedApp, allowedRoot, temporaryRoot: allowedRoot })));
}
