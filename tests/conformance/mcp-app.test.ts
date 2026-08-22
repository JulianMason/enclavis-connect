import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createArtifactStore } from "../../packages/connect/src/internal/artifacts/local-owner.js";
import { mcpAppCsp, readMcpAppArtifact } from "../../packages/connect/src/internal/artifacts/mcp-app.js";
import { handleMcpAppOpen } from "../../packages/connect/src/internal/control/mcp-app-commands.js";
import { startBrowserServer } from "../../packages/connect/src/internal/control/browser-server.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { launchChromeObserver } from "../../scripts/observe-public-ui.mjs";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

const opened = () => {
  const root = mkdtempSync(join(tmpdir(), "enclavis-mcp-app-"));
  const database = openOwnerDatabase(join(root, "owner.sqlite"));
  const artifacts = createArtifactStore(database.database, join(root, "artifacts"));
  cleanup.push(() => { database.close(); rmSync(root, { recursive: true, force: true }); });
  return artifacts;
};

describe("MCP App artifact admission", () => {
  it("admits an immutable declared bundle only when every declared artifact is available", () => {
    const artifacts = opened();
    const entry = artifacts.put(Buffer.from("<!doctype html><button>Open</button>"), "text/html", "App entry", new Date().toISOString());
    const bundle = artifacts.put(Buffer.from(JSON.stringify({ schema: "McpAppBundleV1", entryArtifactId: entry.artifactId, artifactIds: [entry.artifactId] })), "application/vnd.enclavis.mcp-app-bundle+json", "App bundle", new Date().toISOString());
    expect(readMcpAppArtifact(artifacts, bundle.artifactId)).toMatchObject({ schema: "McpAppArtifactV1", artifactId: bundle.artifactId, sha256: entry.sha256, declaredArtifactIds: [entry.artifactId] });
    expect(artifacts.remove(entry.artifactId, new Date().toISOString())).toBe(true);
    expect(readMcpAppArtifact(artifacts, bundle.artifactId)).toBeUndefined();
  });

  it("refuses a bundle whose entry is not declared or whose declaration is malformed", () => {
    const artifacts = opened();
    const entry = artifacts.put(Buffer.from("<!doctype html><p>ok</p>"), "text/html", "App entry", new Date().toISOString());
    for (const value of [
      { schema: "McpAppBundleV1", entryArtifactId: entry.artifactId, artifactIds: [] },
      { schema: "McpAppBundleV1", entryArtifactId: entry.artifactId, artifactIds: [entry.artifactId, entry.artifactId] },
      { schema: "McpAppBundleV1", entryArtifactId: "not-an-artifact", artifactIds: [entry.artifactId] },
    ]) {
      const bundle = artifacts.put(Buffer.from(JSON.stringify(value)), "application/vnd.enclavis.mcp-app-bundle+json", "Malformed app bundle", new Date().toISOString());
      expect(readMcpAppArtifact(artifacts, bundle.artifactId)).toBeUndefined();
    }
  });

  it("admits one immutable self-contained HTML artifact behind a deny-by-default document policy", () => {
    const artifacts = opened();
    const stored = artifacts.put(Buffer.from("<!doctype html><button onclick=\"this.textContent='working'\">Open</button>"), "text/html; charset=utf-8", "Interactive result", new Date().toISOString());
    expect(readMcpAppArtifact(artifacts, stored.artifactId)).toMatchObject({ schema: "McpAppArtifactV1", artifactId: stored.artifactId, sha256: stored.sha256 });
    expect(mcpAppCsp).toContain("connect-src 'none'");
    expect(mcpAppCsp).toContain("sandbox allow-scripts");
  });

  it("refuses a mutable-looking or externally-resourced bundle before a Desktop can open it", () => {
    const artifacts = opened();
    for (const html of ["<script src='https://example.test/app.js'></script>", "<img src='/asset.png'>", "<form action='https://example.test'>", "<meta http-equiv='refresh' content='0;url=https://example.test'>", "<base href='https://example.test/'>"]) {
      const stored = artifacts.put(Buffer.from(html), "text/html", "Unsafe app", new Date().toISOString());
      expect(readMcpAppArtifact(artifacts, stored.artifactId)).toBeUndefined();
    }
  });

  it("refuses non-HTML and tombstoned artifacts", () => {
    const artifacts = opened();
    const json = artifacts.put(Buffer.from("{}"), "application/json", "Data", new Date().toISOString());
    expect(readMcpAppArtifact(artifacts, json.artifactId)).toBeUndefined();
    const html = artifacts.put(Buffer.from("<p>ok</p>"), "text/html", "App", new Date().toISOString());
    expect(artifacts.remove(html.artifactId, new Date().toISOString())).toBe(true);
    expect(readMcpAppArtifact(artifacts, html.artifactId)).toBeUndefined();
  });

  it("mints no app URL until a specific immutable artifact has passed admission", () => {
    const calls: string[] = [];
    const browser = { openMcpApp: (artifactId: string) => { calls.push(artifactId); return { schema: "McpAppOpenV1" as const, artifactId, sha256: "a".repeat(64), url: "http://127.0.0.1:1/v1/apps/token" }; } };
    const valid = "123e4567-e89b-12d3-a456-426614174000";
    expect(handleMcpAppOpen(browser, JSON.stringify({ artifactId: valid }))).toMatchObject({ status: 200 });
    expect(calls).toEqual([valid]);
    expect(handleMcpAppOpen(browser, JSON.stringify({ artifactId: "../owner.sqlite" }))).toMatchObject({ status: 400 });
    expect(calls).toEqual([valid]);
  });

  it("serves a one-use app document with no bearer and a second sandbox policy", async () => {
    const artifacts = opened();
    const stored = artifacts.put(Buffer.from("<!doctype html><button onclick=\"this.textContent='working'\">Open</button>"), "text/html", "Interactive", new Date().toISOString());
    const empty = {} as never;
    const browser = await startBrowserServer(empty, empty, empty, empty, empty, undefined, artifacts);
    try {
      const app = browser.openMcpApp(stored.artifactId);
      expect(app).toBeDefined();
      const served = await fetch(app!.url);
      expect(served.status).toBe(200);
      expect(await served.text()).toContain("this.textContent='working'");
      expect(served.headers.get("content-security-policy")).toContain("connect-src 'none'");
      expect(served.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
      expect((await fetch(app!.url)).status).toBe(404);
    } finally { await browser.close(); }
  });

  it("runs an intended interaction in a real Chrome renderer while network and storage stay denied", async () => {
    const artifacts = opened();
    const entry = artifacts.put(Buffer.from("<!doctype html><button onclick=\"this.textContent='working'\">Open</button>"), "text/html", "Interactive", new Date().toISOString());
    const declaredData = artifacts.put(Buffer.from('{"title":"declared only"}'), "application/json", "App data", new Date().toISOString());
    const bundle = artifacts.put(Buffer.from(JSON.stringify({ schema: "McpAppBundleV1", entryArtifactId: entry.artifactId, artifactIds: [entry.artifactId, declaredData.artifactId] })), "application/vnd.enclavis.mcp-app-bundle+json", "Interactive bundle", new Date().toISOString());
    const empty = {} as never;
    const browser = await startBrowserServer(empty, empty, empty, empty, empty, undefined, artifacts);
    const observer = await launchChromeObserver();
    try {
      const app = browser.openMcpApp(bundle.artifactId);
      await observer.cdp.send("Page.navigate", { url: app!.url });
      expect(await observer.cdp.evaluate("document.querySelector('button')?.click(); document.body.innerText")).toBe("working");
      expect(await observer.cdp.evaluate("fetch('https://example.com').then(() => 'allowed', () => 'blocked')")).toBe("blocked");
      expect(await observer.cdp.evaluate("try { localStorage.setItem('x', 'y'); 'allowed'; } catch { 'blocked'; }")).toBe("blocked");
    } finally { await observer.close(); await browser.close(); }
  }, 30_000);
});
