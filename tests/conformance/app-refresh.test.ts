import { afterEach, describe, expect, it, vi } from "vitest";

const status = { product: { daemon: { status: "healthy", socketTransport: "unix-domain" }, connections: { models: [], toolSources: [] }, catalogue: { models: [], tools: [] }, agentAccess: { agents: [] } }, database: { owner: "connectd" } };

describe("desktop refresh IPC path", () => {
  afterEach(() => {
    vi.resetModules();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  it("reports the exact status response through the single rendered frame call", async () => {
    const nodes = new Map<string, any>([".dot", "#daemon-status", "#transport", "#connections", "#catalogue", "#agents", "#stop", "#uninstall-preserve", "#uninstall-remove"].map((selector) => [selector, { dataset: {}, textContent: "", addEventListener: vi.fn() }]));
    const invoke = vi.fn().mockResolvedValue(status);
    (globalThis as any).document = { title: "", body: { innerText: "" }, visibilityState: "visible", hasFocus: () => true, querySelector: (selector: string) => nodes.get(selector), addEventListener: vi.fn() };
    (globalThis as any).window = { __TAURI__: { core: { invoke } }, addEventListener: vi.fn() };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const frame = invoke.mock.calls.find(([name]) => name === "report_rendered_frame");
    expect(frame?.[1].status).toEqual({ kind: "healthy", statusSnapshot: status });
    expect(invoke.mock.calls.filter(([name]) => name === "report_rendered_frame")).toHaveLength(1);
  });
});
