import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "../../apps/desktop/src/render.js";

/**
 * The smallest document these two files actually use.
 *
 * The surface under test is a page, so it is exercised as a page: nodes are
 * made, appended and replaced, and a click is delivered to the listener the
 * page itself registered. Nothing is reached into.
 */
interface Fake {
  tagName: string;
  dataset: Record<string, string>;
  textContent: string;
  className: string;
  type: string;
  hidden: boolean;
  disabled: boolean;
  value: string;
  children: Fake[];
  listeners: Map<string, (event: unknown) => void>;
  append: (...kids: Fake[]) => void;
  replaceChildren: (...kids: Fake[]) => void;
  querySelectorAll: (selector: string) => Fake[];
  addEventListener: (name: string, handler: (event: unknown) => void) => void;
}

const descendants = (node: Fake): Fake[] => node.children.flatMap((child) => [child, ...descendants(child)]);

const element = (tagName: string): Fake => {
  const node: Fake = {
    tagName,
    dataset: {},
    textContent: "",
    className: "",
    type: "",
    hidden: false,
    disabled: false,
    value: "",
    children: [],
    listeners: new Map(),
    append: (...kids) => { node.children.push(...kids); },
    replaceChildren: (...kids) => { node.children = [...kids]; },
    querySelectorAll: (selector) => descendants(node).filter((child) => child.tagName === selector),
    addEventListener: (name, handler) => { node.listeners.set(name, handler); },
  };
  return node;
};

const selectors = [".dot", "#daemon-status", "#transport", "#connections", "#catalogue", "#agents", "#stop", "#uninstall-preserve", "#uninstall-remove", "#agent-list", "#agent-plan", "#agent-plan-changes", "#agent-message", "#agent-approve", "#agent-cancel"];

const page = () => {
  const nodes = new Map(selectors.map((selector) => [selector, element(selector === "#agent-list" ? "ul" : "div")]));
  return {
    nodes,
    document: {
      title: "",
      body: { innerText: "" },
      visibilityState: "visible",
      hasFocus: () => true,
      createElement: (tagName: string) => element(tagName),
      querySelector: (selector: string) => nodes.get(selector),
      addEventListener: () => undefined,
    },
  };
};

const agent = (installed: boolean, attached: boolean) => ({ agentId: "claude-code", displayName: "Claude Code", installed, attached, generation: attached ? 1 : 0 });

const status = (agents: ReadonlyArray<ReturnType<typeof agent>>) => ({
  product: {
    daemon: { status: "healthy", mode: agents.some((one) => one.attached) ? "active" : "empty", socketTransport: "unix-domain" },
    connections: { models: [], toolSources: [] },
    catalogue: { models: [], tools: [] },
    agentAccess: { agents },
  },
  database: { owner: "connectd" },
});

const buttons = (list: Fake): Fake[] => list.querySelectorAll("button");

describe("the agent rows", () => {
  afterEach(() => { delete (globalThis as { document?: unknown }).document; });

  it("keeps the way back for an agent whose own program is gone", () => {
    const { nodes, document } = page();
    (globalThis as { document?: unknown }).document = document;
    const list = nodes.get("#agent-list")!;

    render(status([agent(true, false)]));
    expect(buttons(list).map((button) => button.textContent)).toStrictEqual(["Connect"]);

    // The owner attaches it, and then its program leaves the machine. Their
    // settings are still edited, so the one change that puts those back must
    // still be offered.
    render(status([agent(false, true)]));
    expect(buttons(list).map((button) => [button.textContent, button.dataset.agentAction])).toStrictEqual([["Disconnect", "detach"]]);
    expect(descendants(list).some((node) => node.textContent === "Connected, but its program is gone from this machine")).toBe(true);

    // An agent that is neither installed nor attached is nothing to act on.
    render(status([agent(false, false)]));
    expect(buttons(list)).toStrictEqual([]);
  });
});

describe("the agent panel", () => {
  afterEach(() => {
    vi.resetModules();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  const plan = { schema: "AgentPlanV1", status: "ready", planId: "plan-1", planDigest: "a".repeat(64), changeSummary: { redactedChanges: ["Sends Claude Code to Connect for models."] } };

  it("sends one answer for one plan, whichever button the owner reaches next", async () => {
    const { nodes, document } = page();
    let settle: (value: unknown) => void = () => undefined;
    const invoke = vi.fn((name: string) => {
      if (name === "connect_status") return Promise.resolve(status([agent(true, false)]));
      if (name === "connect_agent_prepare") return Promise.resolve(plan);
      if (name === "connect_agent_apply") return new Promise((resolve) => { settle = resolve; });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const list = nodes.get("#agent-list")!;
    const button = buttons(list)[0]!;
    list.listeners.get("click")?.({ target: { closest: () => button } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#agent-plan")!.hidden).toBe(false);

    // The owner approves, and then reaches for Cancel while the daemon is still
    // working. Sending that too would leave two answers racing for one change,
    // and the owner reading whichever finished last.
    nodes.get("#agent-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#agent-cancel")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.filter(([name]) => name === "connect_agent_apply")).toHaveLength(1);
    expect(invoke.mock.calls.find(([name]) => name === "connect_agent_apply")?.[1]).toMatchObject({ decision: "approve" });

    settle({ schema: "AgentResultV1", status: "applied", planId: "plan-1", planDigest: "a".repeat(64), currentGeneration: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#agent-message")!.textContent).toContain("Claude Code is connected");
  });

  it("tells the owner how many times their agent is about to run", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string) => {
      if (name === "connect_status") return Promise.resolve(status([agent(true, false)]));
      if (name === "connect_agent_prepare") return Promise.resolve(plan);
      if (name === "connect_agent_apply") return new Promise(() => undefined);
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const list = nodes.get("#agent-list")!;
    list.listeners.get("click")?.({ target: { closest: () => buttons(list)[0]! } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#agent-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Attaching runs the agent's own program twice. Saying once would be the
    // page telling the owner something that is not so about their machine.
    expect(nodes.get("#agent-message")!.textContent).toContain("starts Claude Code twice");
  });
});
