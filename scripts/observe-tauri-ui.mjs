import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";

const runAppleScript = (script, timeout = 3_000) => execFileSync("osascript", ["-e", script], { encoding: "utf8", timeout }).trim();
const frontmostProcess = () => {
  try { return runAppleScript('tell application "System Events" to get name of first process whose frontmost is true'); } catch { return ""; }
};
const windowTitle = (processName) => {
  try { return runAppleScript(`tell application "System Events" to tell process ${JSON.stringify(processName)} to get name of window 1`, 3_000); } catch { return ""; }
};
const validateScreenshotPath = (path, allowedRoot) => {
  const validated = typeof allowedRoot === "string" && allowedRoot.length > 0 && !allowedRoot.includes("..") && path.startsWith(`${allowedRoot}/`);
  const standalone = typeof path === "string" && path.startsWith("/tmp/enclavis-connect-c0-live-");
  if (typeof path !== "string" || (!validated && !standalone) || path.includes("..")) throw new Error("refusing an unvalidated Tauri screenshot path");
  return path;
};

/**
 * Release WebKit deliberately remains non-inspectable: enabling WebKit
 * inspection would require Safari developer settings, which is not part of
 * the product acceptance path. This observer therefore records the actual
 * Launch Services window and a lossless screenshot of its rendered surface.
 * It never OCRs or manufactures DOM text.
 */
export const observeTauriUi = async ({ screenshotPath, allowedRoot, expectedWindowTitle, timeoutMs = 5_000 } = {}) => {
  const path = validateScreenshotPath(screenshotPath, allowedRoot);
  try { runAppleScript('tell application id "com.enclavis.connect" to activate', 3_000); } catch {}
  try { runAppleScript('tell application "System Events" to tell process "enclavis-connect-desktop" to set frontmost to true', 3_000); } catch {}
  const deadline = Date.now() + timeoutMs;
  let frontmost = "";
  while (Date.now() < deadline) {
    frontmost = frontmostProcess();
    if (["Enclavis Connect", "enclavis-connect-desktop"].includes(frontmost)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!["Enclavis Connect", "enclavis-connect-desktop"].includes(frontmost)) throw new Error(`installed Tauri app is not the frontmost Launch Services process: ${frontmost || "unknown"}`);
  const title = windowTitle(frontmost);
  if (expectedWindowTitle && !title.includes(expectedWindowTitle)) throw new Error(`installed Tauri window title did not expose expected rendered refresh state: ${title || "unknown"}`);
  execFileSync("screencapture", ["-x", "-t", "png", path], { timeout: 5_000, stdio: "ignore" });
  const size = statSync(path).size;
  if (!existsSync(path) || size < 256) throw new Error("installed Tauri screenshot was not captured");
  return { application: "Enclavis Connect", frontmost, window_title: title, screenshot_path: path, screenshot_bytes: size, rendered: true, observer: "Launch Services + shallow System Events title + screencapture", inspectability: "not enabled" };
};

const activateAndKey = (keyCode, count = 1) => {
  const presses = Array.from({ length: count }, () => `key code ${keyCode}`).join("\n        ");
  const script = `tell application "Enclavis Connect" to activate
tell application "System Events"
  tell process "Enclavis Connect"
    ${presses}
  end tell
end tell`;
  runAppleScript(script, 5_000);
};

/** Keyboard navigation is a public macOS interaction with the rendered app; no private IPC or DOM is used. */
export const clickTauriButton = (name) => {
  const buttonOrder = {
    "Remove app, preserve state": 5,
    "Remove app and state": 6,
  };
  const count = buttonOrder[name];
  if (!count) throw new Error(`unsupported public Tauri action: ${name}`);
  activateAndKey(48, count);
  activateAndKey(49);
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const screenshotPath = process.argv[2];
  console.log(JSON.stringify(await observeTauriUi({ screenshotPath })));
}
