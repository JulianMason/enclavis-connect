import { describe, expect, it, afterEach } from "vitest";
import { render } from "../../apps/desktop/src/render.js";

const makeDocument = () => {
  const nodes = new Map([
    [".dot", { dataset: {} as Record<string, string> }],
    ["#daemon-status", { textContent: "" }],
    ["#transport", { textContent: "" }],
    ["#connections", { textContent: "" }],
    ["#catalogue", { textContent: "" }],
    ["#agents", { textContent: "" }],
  ]);
  return { querySelector: (selector: string) => nodes.get(selector) };
};

const status = (daemonStatus: "healthy" | "degraded") => ({
  product: {
    daemon: { status: daemonStatus, mode: daemonStatus === "healthy" ? "empty" : "degraded", socketTransport: "unix-domain" },
    connections: { models: [], toolSources: [] },
    catalogue: { models: [], tools: [] },
    agentAccess: { agents: [] },
  },
  database: { owner: "connectd" },
});

describe("shared health indicator render", () => {
  afterEach(() => { delete (globalThis as { document?: unknown }).document; });

  it.each([["healthy", "healthy", "connectd is healthy"], ["degraded", "unavailable", "connectd is unavailable"]] as const)("renders the %s daemon state in the DOM", (daemonStatus, indicatorState, text) => {
    const document = makeDocument();
    (globalThis as { document?: unknown }).document = document;
    render(status(daemonStatus));
    expect(document.querySelector(".dot")?.dataset.indicatorState).toBe(indicatorState);
    expect(document.querySelector("#daemon-status")?.textContent).toBe(text);
  });

  it("renders the canonical unavailable projection when status observation fails", () => {
    const document = makeDocument();
    (globalThis as { document?: unknown }).document = document;
    render();
    expect(document.querySelector(".dot")?.dataset.indicatorState).toBe("unavailable");
    expect(document.querySelector("#daemon-status")?.textContent).toBe("connectd is unavailable");
    expect(document.querySelector("#transport")?.textContent).toBe("Waiting for the one local owner");
    expect(document.querySelector("#connections")?.textContent).toContain("Unavailable while connectd is stopped");
    expect(document.querySelector("#catalogue")?.textContent).toContain("Unavailable while connectd is stopped");
    expect(document.querySelector("#agents")?.textContent).toContain("Unavailable while connectd is stopped");
  });
});
