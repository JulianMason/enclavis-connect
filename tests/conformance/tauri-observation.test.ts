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

const observation = ({ screenshotPath, refreshCount, capturedAt = refreshCount, bytes, schema = "C0RenderedWindowV2", error }: { screenshotPath: string; refreshCount: number; capturedAt?: number | null; bytes?: Buffer | null; schema?: string; error?: string }) => JSON.stringify({
  schema,
  process_id: 123,
  title: "Enclavis Connect",
  indicator_state: "healthy",
  rendered_text: `frame ${refreshCount}`,
  indicator_color: "green",
  status_snapshot: { product: { daemon: { status: "healthy" } } },
  status_reason: null,
  refresh_count: refreshCount,
  screenshot_captured_at_refresh_count: capturedAt,
  screenshot_path: screenshotPath,
  screenshot_bytes: bytes?.length ?? null,
  screenshot_sha256: bytes ? createHash("sha256").update(bytes).digest("hex") : null,
  content_non_blank: bytes ? true : null,
  ui_build_sha256: "a".repeat(64),
  ...(error ? { error } : {}),
});

describe("fail-closed UI observation", () => {
  it("rejects a valid-looking image that is not the app-owned returned image", () => {
    const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256)]);
    expect(() => validateAppOwnedPng({ observation: { schema: "C0RenderedWindowV2", process_id: 123, screenshot_path: "/tmp/app.png", screenshot_bytes: bytes.length, screenshot_sha256: "foreign" }, expectedPath: "/tmp/app.png", bytes })).toThrow();
  });

  it("does not allow callers to bypass screenshot generation coherence", async () => {
    await expect(observeTauriUi({ requireCurrentScreenshot: false })).rejects.toThrow("cannot be disabled");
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

  it("waits for the current generation when an older capture completes after the projection advanced", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-tauri-generation-race-test-"));
    const screenshotPath = join(temporaryRoot, "capture.png");
    const observationPath = join(temporaryRoot, "observation.json");
    const olderBytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256, 1)]);
    const currentBytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256, 2)]);
    const nativeObserver = (_app: string, _root: string, mode: string) => {
      if (mode === "activate") {
        writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 2, capturedAt: null }));
        setTimeout(() => { writeFileSync(screenshotPath, olderBytes); writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 2, capturedAt: 1, bytes: olderBytes })); }, 20);
        setTimeout(() => { writeFileSync(screenshotPath, currentBytes); writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 2, bytes: currentBytes })); }, 60);
      }
      return { target_pid: 123, is_target_frontmost: true, frontmost_name: "Recovered" };
    };
    try {
      const result = await observeTauriUi({ screenshotPath, allowedRoot: temporaryRoot, installedApp: "/tmp/Recovered.app", temporaryRoot, observationPath, expectedProcessId: 123, expectedRefreshCount: 2, observationTimeoutMs: 300, nativeObserver });
      expect(result.refresh_count).toBe(2);
      expect(result.evidence_bytes).toEqual(currentBytes);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("never accepts a stale-only capture for the requested generation", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-tauri-stale-generation-test-"));
    const screenshotPath = join(temporaryRoot, "capture.png");
    const observationPath = join(temporaryRoot, "observation.json");
    const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256, 3)]);
    const nativeObserver = (_app: string, _root: string, mode: string) => {
      if (mode === "activate") {
        writeFileSync(screenshotPath, bytes);
        writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 2, capturedAt: 1, bytes }));
      }
      return { target_pid: 123, is_target_frontmost: true, frontmost_name: "Recovered" };
    };
    try {
      await expect(observeTauriUi({ screenshotPath, allowedRoot: temporaryRoot, installedApp: "/tmp/Recovered.app", temporaryRoot, observationPath, expectedProcessId: 123, expectedRefreshCount: 2, observationTimeoutMs: 120, nativeObserver })).rejects.toThrow("did not report an app-owned WKWebView snapshot");
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("keeps a capture error attached to its generation while accepting a later frame", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-tauri-error-generation-test-"));
    const screenshotPath = join(temporaryRoot, "capture.png");
    const observationPath = join(temporaryRoot, "observation.json");
    const bytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256, 4)]);
    const nativeObserver = (_app: string, _root: string, mode: string) => {
      if (mode === "activate") {
        writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 1, capturedAt: null, schema: "C0RenderedWindowErrorV2", error: "uniform image" }));
        setTimeout(() => { writeFileSync(screenshotPath, bytes); writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 2, bytes })); }, 20);
      }
      return { target_pid: 123, is_target_frontmost: true, frontmost_name: "Recovered" };
    };
    try {
      const result = await observeTauriUi({ screenshotPath, allowedRoot: temporaryRoot, installedApp: "/tmp/Recovered.app", temporaryRoot, observationPath, expectedProcessId: 123, expectedRefreshCount: 2, observationTimeoutMs: 300, nativeObserver });
      expect(result.refresh_count).toBe(2);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("rejects a JSON and PNG pair that changes during the stability checks", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-tauri-mutation-test-"));
    const screenshotPath = join(temporaryRoot, "capture.png");
    const observationPath = join(temporaryRoot, "observation.json");
    const firstBytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256, 5)]);
    const secondBytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256, 6)]);
    let inspections = 0;
    const nativeObserver = (_app: string, _root: string, mode: string) => {
      if (mode === "activate") {
        writeFileSync(screenshotPath, firstBytes);
        writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 1, bytes: firstBytes }));
      } else if (++inspections === 1) {
        writeFileSync(screenshotPath, secondBytes);
        writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 2, bytes: secondBytes }));
      }
      return { target_pid: 123, is_target_frontmost: true, frontmost_name: "Recovered" };
    };
    try {
      const result = await observeTauriUi({ screenshotPath, allowedRoot: temporaryRoot, installedApp: "/tmp/Recovered.app", temporaryRoot, observationPath, expectedProcessId: 123, observationTimeoutMs: 300, nativeObserver });
      expect(result.refresh_count).toBe(2);
      expect(result.evidence_bytes).toEqual(secondBytes);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("returns the exact validated buffer for the final proof writer", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "enclavis-tauri-proof-buffer-test-"));
    const screenshotPath = join(temporaryRoot, "capture.png");
    const observationPath = join(temporaryRoot, "observation.json");
    const validatedBytes = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(256, 7)]);
    const proofPath = join(temporaryRoot, "proof.png");
    const nativeObserver = (_app: string, _root: string, mode: string) => {
      if (mode === "activate") { writeFileSync(screenshotPath, validatedBytes); writeFileSync(observationPath, observation({ screenshotPath, refreshCount: 1, bytes: validatedBytes })); }
      return { target_pid: 123, is_target_frontmost: true, frontmost_name: "Recovered" };
    };
    try {
      const result = await observeTauriUi({ screenshotPath, allowedRoot: temporaryRoot, installedApp: "/tmp/Recovered.app", temporaryRoot, observationPath, expectedProcessId: 123, observationTimeoutMs: 300, nativeObserver });
      writeFileSync(screenshotPath, Buffer.concat([Buffer.from("89504e470d0a1a", "hex"), Buffer.alloc(256, 8)]));
      writeFileSync(proofPath, result.evidence_bytes);
      expect(readFileSync(proofPath)).toEqual(validatedBytes);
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
