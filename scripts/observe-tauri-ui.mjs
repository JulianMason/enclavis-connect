import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sourcePath = new URL("./tauri-native-observer.swift", import.meta.url).pathname;
let helperPath;

const validateScreenshotPath = (path, allowedRoot) => {
  const validated = typeof allowedRoot === "string" && allowedRoot.length > 0 && !allowedRoot.includes("..") && path.startsWith(`${allowedRoot}/`);
  const standalone = typeof path === "string" && path.startsWith("/tmp/enclavis-connect-c0-live-");
  if (typeof path !== "string" || (!validated && !standalone) || path.includes("..")) throw new Error("refusing an unvalidated Tauri screenshot path");
  return path;
};

const ensureHelper = (temporaryRoot) => {
  if (helperPath && existsSync(helperPath)) return helperPath;
  if (typeof temporaryRoot !== "string" || !temporaryRoot.startsWith(`${tmpdir()}/enclavis-connect-c0-live-`)) throw new Error("refusing an unvalidated AppKit observer root");
  helperPath = join(temporaryRoot, "tauri-native-observer");
  execFileSync("swiftc", ["-O", "-framework", "AppKit", sourcePath, "-o", helperPath], { timeout: 30_000, stdio: "ignore" });
  return helperPath;
};

const native = (installedApp, temporaryRoot, mode) => {
  if (typeof installedApp !== "string" || !installedApp.endsWith(".app") || installedApp.includes("..")) throw new Error("refusing an unvalidated installed Tauri app path");
  const output = execFileSync(ensureHelper(temporaryRoot), [installedApp, mode], { encoding: "utf8", timeout: 5_000 });
  return JSON.parse(output);
};

/**
 * The release WebKit remains deliberately non-inspectable: Safari settings and
 * Accessibility automation are not product acceptance dependencies. This
 * observer uses Launch Services/AppKit to activate the installed app, checks
 * the actual frontmost NSRunningApplication, then captures its rendered pixels.
 */
export const observeTauriUi = async ({ screenshotPath, allowedRoot, expectedWindowTitle, installedApp, temporaryRoot = allowedRoot, observationPath, timeoutMs = 5_000 } = {}) => {
  const path = validateScreenshotPath(screenshotPath, allowedRoot);
  const deadline = Date.now() + timeoutMs;
  let observed;
  while (Date.now() < deadline) {
    observed = native(installedApp, temporaryRoot, "activate");
    if (observed.is_target_frontmost === true) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!observed?.is_target_frontmost) throw new Error(`installed Tauri app is not the frontmost Launch Services process: ${observed?.frontmost_name ?? "unknown"}`);
  let renderedTitle = "";
  if (observationPath) {
    const titleDeadline = Date.now() + timeoutMs;
    while (Date.now() < titleDeadline) {
      try { renderedTitle = JSON.parse(readFileSync(observationPath, "utf8")).title ?? ""; } catch {}
      if (renderedTitle) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  if (expectedWindowTitle && !renderedTitle.includes(expectedWindowTitle)) throw new Error(`installed Tauri app did not report its app-owned rendered title: ${renderedTitle || "unknown"}`);
  execFileSync("screencapture", ["-x", "-t", "png", path], { timeout: 5_000, stdio: "ignore" });
  const size = statSync(path).size;
  if (!existsSync(path) || size < 256) throw new Error("installed Tauri screenshot was not captured");
  return { application: observed.frontmost_name, frontmost: observed.frontmost_name, window_title: renderedTitle, screenshot_path: path, screenshot_bytes: size, rendered: true, observer: "Launch Services + AppKit NSRunningApplication + screencapture", inspectability: "not enabled", native_observation: observed };
};

export const backgroundTauriUi = (installedApp, temporaryRoot) => {
  execFileSync("open", ["-a", "/System/Library/CoreServices/Finder.app"], { stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL" });
  const observed = native(installedApp, temporaryRoot, "inspect");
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
