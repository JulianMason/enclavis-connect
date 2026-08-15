import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { observeTauriUi, validateAppOwnedPng } from "../../scripts/observe-tauri-ui.mjs";

const observerSource = readFileSync(new URL("../../scripts/observe-tauri-ui.mjs", import.meta.url), "utf8");
const liveSource = readFileSync(new URL("../../scripts/c0-live.mjs", import.meta.url), "utf8");
const appSource = readFileSync(new URL("../../apps/desktop/src/app.js", import.meta.url), "utf8");

describe("fail-closed UI observation", () => {
  it("rejects a valid-looking image that is not the app-owned returned image", () => {
    const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256)]);
    expect(() => validateAppOwnedPng({ observation: { schema: "C0RenderedWindowV1", screenshot_path: "/tmp/app.png", screenshot_bytes: bytes.length, screenshot_sha256: "foreign" }, expectedPath: "/tmp/app.png", bytes })).toThrow();
  });

  it("fails when the recovered Tauri window observation is absent", async () => {
    await expect(observeTauriUi({
      screenshotPath: "/tmp/enclavis-connect-c0-live-recovered.png",
      allowedRoot: "/tmp/enclavis-connect-c0-live-recovered",
      installedApp: "/tmp/Recovered.app",
      temporaryRoot: "/tmp/enclavis-connect-c0-live-recovered",
      observationPath: "/tmp/enclavis-connect-c0-live-recovered-observation.json",
      timeoutMs: 1,
      nativeObserver: () => ({ is_target_frontmost: true, frontmost_name: "Recovered" }),
    })).rejects.toThrow("did not report an app-owned WKWebView snapshot");
  });

  it("requires a contemporaneous frontmost recheck and never uses screen capture", () => {
    expect(observerSource).not.toContain("screencapture");
    expect(observerSource).not.toMatch(/rendered:\s*true/);
    expect(observerSource).toContain('nativeObserver(installedApp, temporaryRoot, "inspect")');
    expect(observerSource).toContain("lost frontmost focus");
  });

  it("does not file lifecycle images before their actions", () => {
    const preserveAction = liveSource.indexOf('launchTauri({ args: ["--c0-lifecycle=uninstall-preserve"] })');
    const preserveImage = liveSource.indexOf("observeInstalledTauri(tauriScreenshotName)", preserveAction);
    const removeAction = liveSource.indexOf('launchTauri({ args: ["--c0-lifecycle=uninstall-remove"] })');
    const removeImage = liveSource.indexOf("observeInstalledTauri(tauriScreenshotName)", removeAction);
    expect(preserveAction).toBeGreaterThan(-1);
    expect(removeAction).toBeGreaterThan(-1);
    expect(preserveImage).toBeGreaterThan(preserveAction);
    expect(removeImage).toBeGreaterThan(removeAction);
  });

  it("requires both application visibility and focus guards", () => {
    expect(appSource).toContain('document.visibilityState === "visible"');
    expect(appSource).toContain("document.hasFocus()");
  });
});
