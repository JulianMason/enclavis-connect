import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { observeTauriUi, validateAppOwnedPng } from "../../scripts/observe-tauri-ui.mjs";

const observerSource = readFileSync(new URL("../../scripts/observe-tauri-ui.mjs", import.meta.url), "utf8");
const liveSource = readFileSync(new URL("../../scripts/c0-live.mjs", import.meta.url), "utf8");
const appSource = readFileSync(new URL("../../apps/desktop/src/app.js", import.meta.url), "utf8");
const renderSource = readFileSync(new URL("../../apps/desktop/src/render.js", import.meta.url), "utf8");
const tauriSource = readFileSync(new URL("../../apps/desktop/src-tauri/src/lib.rs", import.meta.url), "utf8");

describe("fail-closed UI observation", () => {
  it("rejects a valid-looking image that is not the app-owned returned image", () => {
    const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256)]);
    expect(() => validateAppOwnedPng({ observation: { schema: "C0RenderedWindowV2", process_id: 123, screenshot_path: "/tmp/app.png", screenshot_bytes: bytes.length, screenshot_sha256: "foreign" }, expectedPath: "/tmp/app.png", bytes })).toThrow();
  });

  it("fails when the recovered Tauri window observation is absent", async () => {
    await expect(observeTauriUi({
      screenshotPath: "/tmp/enclavis-connect-c0-live-recovered.png",
      allowedRoot: "/tmp/enclavis-connect-c0-live-recovered",
      installedApp: "/tmp/Recovered.app",
      temporaryRoot: "/tmp/enclavis-connect-c0-live-recovered",
      observationPath: "/tmp/enclavis-connect-c0-live-recovered-observation.json",
       observationTimeoutMs: 1,
      nativeObserver: () => ({ is_target_frontmost: true, frontmost_name: "Recovered" }),
    })).rejects.toThrow("did not report an app-owned WKWebView snapshot");
  });

  it("does not accept a pre-capture rendered observation", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-tauri-observation-test-"));
    const screenshotPath = join(temporaryRoot, "capture.png");
    const observationPath = join(temporaryRoot, "observation.json");
    const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256)]);
    writeFileSync(screenshotPath, bytes);
    writeFileSync(observationPath, JSON.stringify({
      schema: "C0RenderedWindowV2",
      process_id: 123,
      title: "Enclavis Connect",
      refresh_count: 1,
      screenshot_captured_at_refresh_count: null,
      screenshot_path: screenshotPath,
      screenshot_bytes: null,
      screenshot_sha256: null,
      content_non_blank: null,
    }));
    try {
      await expect(observeTauriUi({
        screenshotPath,
        allowedRoot: temporaryRoot,
        installedApp: "/tmp/Recovered.app",
        temporaryRoot,
        observationPath,
        expectedProcessId: 123,
        observationTimeoutMs: 20,
        nativeObserver: () => ({ target_pid: 123, is_target_frontmost: true, frontmost_name: "Recovered" }),
      })).rejects.toThrow("did not report an app-owned WKWebView snapshot");
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("requires a contemporaneous frontmost recheck and never uses screen capture", () => {
    expect(observerSource).not.toContain("screencapture");
    expect(tauriSource).toContain("WKSnapshotConfiguration");
    expect(tauriSource).toContain("window.with_webview");
    expect(observerSource).not.toMatch(/rendered:\s*true/);
    expect(observerSource).toContain('nativeObserver(installedApp, temporaryRoot, "inspect")');
    expect(observerSource).toContain("lost frontmost focus");
  });

  it("keeps polling after a transient snapshot error", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-tauri-observation-retry-test-"));
    const screenshotPath = join(temporaryRoot, "capture.png");
    const observationPath = join(temporaryRoot, "observation.json");
    const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256, 1)]);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const nativeObserver = (_app: string, _root: string, mode: string) => {
      if (mode === "activate") {
        writeFileSync(observationPath, JSON.stringify({ schema: "C0RenderedWindowErrorV2", process_id: 123, screenshot_path: screenshotPath, error: "transient" }));
        setTimeout(() => { writeFileSync(screenshotPath, bytes); writeFileSync(observationPath, JSON.stringify({ schema: "C0RenderedWindowV2", process_id: 123, title: "Enclavis Connect", refresh_count: 2, screenshot_captured_at_refresh_count: 2, screenshot_path: screenshotPath, screenshot_bytes: bytes.length, screenshot_sha256: digest, content_non_blank: true, rendered_text: "ready", indicator_state: "healthy", indicator_color: "green", status_snapshot: { product: { daemon: { status: "healthy" } } }, ui_build_sha256: "a".repeat(64) })); }, 20);
      }
      return { target_pid: 123, is_target_frontmost: true, frontmost_name: "Recovered" };
    };
    try {
      const result = await observeTauriUi({ screenshotPath, allowedRoot: temporaryRoot, installedApp: "/tmp/Recovered.app", temporaryRoot, observationPath, observationTimeoutMs: 300, nativeObserver });
      expect(result.refresh_count).toBe(2);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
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
    expect(renderSource).toContain('if (node.textContent !== text) node.textContent = text;');
    expect(appSource).toContain('report_rendered_frame", { title: "Enclavis Connect", refreshCount, indicatorState: projection.indicator, renderedText: document.body.innerText');
    expect(appSource).not.toContain("refresh ${refreshCount}");
    expect(observerSource).toContain("C0RenderedWindowV2");
    expect(observerSource).toContain("expectedRefreshCount");
  });
});
