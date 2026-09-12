import { afterEach, describe, expect, it, vi } from "vitest";

const status = { product: { daemon: { status: "healthy", socketTransport: "unix-domain" }, connections: { models: [], toolSources: [] }, catalogue: { models: [], tools: [] }, agentAccess: { agents: [] } }, database: { owner: "connectd" }, pendingApprovals: [] };
const transientElement = () => ({ dataset: {}, textContent: "", addEventListener: vi.fn(), querySelector: () => undefined });

describe("desktop refresh IPC path", () => {
  afterEach(() => {
    vi.resetModules();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  it("reports the exact status response through the single rendered frame call", async () => {
    const nodes = new Map<string, any>([".dot", "#daemon-status", "#transport", "#runtime-identity", "#connections", "#catalogue", "#agents", "#stop", "#uninstall-preserve", "#uninstall-remove"].map((selector) => [selector, { dataset: {}, textContent: "", addEventListener: vi.fn() }]));
    const invoke = vi.fn().mockResolvedValue(status);
    (globalThis as any).document = { title: "", body: { innerText: "" }, visibilityState: "visible", hasFocus: () => true, querySelector: (selector: string) => nodes.get(selector), createElement: transientElement, addEventListener: vi.fn() };
    (globalThis as any).window = { __TAURI__: { core: { invoke } }, addEventListener: vi.fn() };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const frame = invoke.mock.calls.find(([name]) => name === "report_rendered_frame");
    expect(frame?.[1].status).toEqual({ kind: "healthy", statusSnapshot: status });
    expect(frame?.[1].refreshCount).toBe(1);
    expect(invoke.mock.calls.filter(([name]) => name === "report_rendered_frame")).toHaveLength(1);
  });

  it("advances healthy and unavailable generations, including across a rejected invoke", async () => {
    const nodes = new Map<string, any>([".dot", "#daemon-status", "#transport", "#runtime-identity", "#connections", "#catalogue", "#agents", "#stop", "#uninstall-preserve", "#uninstall-remove"].map((selector) => [selector, { dataset: {}, textContent: "", addEventListener: vi.fn() }]));
    let healthy = true;
    let focused = true;
    let reportCalls = 0;
    const invoke = vi.fn((name: string, payload?: { envelope?: { actionId?: string } }) => {
      if (name === "connect_control" && payload?.envelope?.actionId === "product.status") return healthy ? Promise.resolve(status) : Promise.reject(new Error("connectd stopped"));
      if (name !== "report_rendered_frame") return Promise.resolve(undefined);
      reportCalls += 1;
      if (reportCalls === 1) {
        const rejected = Promise.reject(new Error("rejected frame invoke"));
        void rejected.catch(() => undefined);
        return rejected;
      }
      return Promise.resolve();
    });
    const listeners = new Map<string, () => void>();
    (globalThis as any).document = { title: "", body: { innerText: "" }, visibilityState: "visible", hasFocus: () => focused, querySelector: (selector: string) => nodes.get(selector), createElement: transientElement, addEventListener: vi.fn() };
    (globalThis as any).window = { __TAURI__: { core: { invoke } }, addEventListener: (name: string, handler: () => void) => listeners.set(name, handler) };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    healthy = false;
    focused = false;
    listeners.get("blur")?.();
    focused = true;
    listeners.get("focus")?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const reports = invoke.mock.calls.filter(([name]) => name === "report_rendered_frame").map(([, frame]) => frame as { refreshCount: number; status: { kind: string } });
    expect(reports).toHaveLength(2);
    expect(reports.map((frame) => frame.refreshCount)).toEqual([1, 2]);
    expect(reports.map((frame) => frame.status.kind)).toEqual(["healthy", "unavailable"]);
  });

  it("does not start the app refresh while hidden or unfocused", async () => {
    const nodes = new Map<string, any>([".dot", "#daemon-status", "#transport", "#runtime-identity", "#connections", "#catalogue", "#agents", "#stop", "#uninstall-preserve", "#uninstall-remove"].map((selector) => [selector, { dataset: {}, textContent: "", addEventListener: vi.fn() }]));
    let visibility = "hidden";
    let focused = false;
    const documentListeners = new Map<string, () => void>();
    const invoke = vi.fn().mockResolvedValue(status);
    (globalThis as any).document = { title: "", body: { innerText: "" }, get visibilityState() { return visibility; }, hasFocus: () => focused, querySelector: (selector: string) => nodes.get(selector), createElement: transientElement, addEventListener: (name: string, handler: () => void) => documentListeners.set(name, handler) };
    (globalThis as any).window = { __TAURI__: { core: { invoke } }, addEventListener: vi.fn() };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.filter(([name, payload]) => name === "connect_control" && payload?.envelope?.actionId === "product.status")).toHaveLength(0);
    visibility = "visible";
    focused = true;
    expect(documentListeners.has("visibilitychange")).toBe(true);
    documentListeners.get("visibilitychange")?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.filter(([name, payload]) => name === "connect_control" && payload?.envelope?.actionId === "product.status")).toHaveLength(1);
  });
});
