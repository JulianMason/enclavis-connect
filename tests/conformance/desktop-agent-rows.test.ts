import { afterEach, describe, expect, it } from "vitest";
import { render } from "../../apps/desktop/src/render.js";

type Fake = {
  readonly tagName: string;
  readonly dataset: Record<string, string>;
  textContent: string;
  className: string;
  type: string;
  hidden: boolean;
  disabled: boolean;
  value: string;
  children: Fake[];
  listeners: Map<string, (event: { type?: string }) => void>;
  append: (...children: Fake[]) => void;
  replaceChildren: (...children: Fake[]) => void;
  querySelector: (selector: string) => Fake | undefined;
  querySelectorAll: (selector: string) => Fake[];
  setAttribute: (name: string, value: string) => void;
  addEventListener: (name: string, handler: (event: unknown) => void) => void;
  dispatchEvent: (event: { type?: string }) => boolean;
};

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
    append: (...children) => { node.children.push(...children); },
    replaceChildren: (...children) => { node.children = [...children]; },
    querySelector: (selector) => selector.startsWith("#") ? undefined : descendants(node).find((child) => child.tagName === selector),
    querySelectorAll: (selector) => descendants(node).filter((child) => child.tagName === selector),
    setAttribute: () => undefined,
    addEventListener: (name, handler) => { node.listeners.set(name, handler); },
    dispatchEvent: (event) => { node.listeners.get(event.type ?? "")?.(event); return true; },
  };
  return node;
};

const selectors = [".dot", "#daemon-status", "#transport", "#runtime-identity", "#connections", "#catalogue", "#agents", "#agent-list"];
const page = () => {
  const nodes = new Map(selectors.map((selector) => [selector, element(selector === "#agent-list" ? "ul" : "div")]));
  return {
    nodes,
    document: {
      createElement: (tagName: string) => element(tagName),
      querySelector: (selector: string) => nodes.get(selector),
    },
  };
};

const agent = (installed: boolean, attached: boolean) => ({ agentId: "claude-code", displayName: "Claude Code", installed, attached, generation: attached ? 1 : 0 });
const status = (agents: readonly ReturnType<typeof agent>[]) => ({
  product: {
    daemon: { status: "healthy", mode: agents.some((one) => one.attached) ? "active" : "empty", socketTransport: "unix-domain" },
    connections: { models: [], toolSources: [] },
    catalogue: { models: [], tools: [] },
    agentAccess: { agents },
  },
  database: { owner: "connectd" },
});
const buttons = (list: Fake): Fake[] => list.querySelectorAll("button");
const agentToolkit = (list: Fake, agentId = "claude-code"): Fake | undefined => descendants(list).find((node) => node.dataset.agentToolkitFor === agentId);

describe("the agent rows", () => {
  afterEach(() => { delete (globalThis as { document?: unknown }).document; });

  it("keeps the way back for an agent whose own program is gone", () => {
    const { nodes, document } = page();
    (globalThis as { document?: unknown }).document = document;
    const list = nodes.get("#agent-list")!;

    render(status([agent(true, false)]));
    expect(buttons(list).map((button) => button.textContent)).toStrictEqual(["Connect models", "Connect models + tools"]);

    render(status([agent(false, true)]));
    expect(buttons(list).map((button) => [button.textContent, button.dataset.agentAction])).toStrictEqual([["Disconnect", "detach"]]);
    expect(descendants(list).some((node) => node.textContent === "Connected, but its program is gone from this machine")).toBe(true);

    render(status([agent(false, false)]));
    expect(buttons(list)).toStrictEqual([]);
  });

  it("names the attached agent's active Toolkit and carries it on Repair", () => {
    const { nodes, document } = page();
    (globalThis as { document?: unknown }).document = document;
    const current = status([{ ...agent(true, true), toolkitId: "engineering" }]);
    current.product.toolkits = { toolkits: [{ toolkitId: "engineering", label: "Engineering", lifecycleState: "active" }] };

    render(current);

    const list = nodes.get("#agent-list")!;
    expect(descendants(list).some((node) => node.textContent === "Connected · Toolkit Engineering (engineering)")).toBe(true);
    expect(buttons(list).find((button) => button.dataset.agentAction === "repair")?.dataset.agentToolkitId).toBe("engineering");
  });

  it("keeps a drifted attachment repairable with its current Toolkit", () => {
    const { nodes, document } = page();
    (globalThis as { document?: unknown }).document = document;
    const current = status([{ ...agent(true, false), needsRepair: true, toolkitId: "engineering" }]);
    current.product.toolkits = { toolkits: [{ toolkitId: "engineering", label: "Engineering", lifecycleState: "active" }] };

    render(current);

    const list = nodes.get("#agent-list")!;
    expect(descendants(list).some((node) => node.textContent === "Repair required · Toolkit Engineering (engineering)")).toBe(true);
    expect(buttons(list).map((button) => button.dataset.agentAction)).toEqual(["repair", "detach"]);
    expect(buttons(list).map((button) => button.textContent)).toEqual(["Repair", "Disconnect"]);
    expect(buttons(list).some((button) => button.dataset.agentAction === "attach_model")).toBe(false);
    expect(buttons(list).find((button) => button.dataset.agentAction === "repair")?.dataset.agentToolkitId).toBe("engineering");
  });

  it("keeps attached agents' Toolkit choices independent", () => {
    const { nodes, document } = page();
    (globalThis as { document?: unknown }).document = document;
    const current = status([
      { ...agent(true, true), toolkitId: "engineering" },
      { ...agent(true, true), agentId: "kilo", displayName: "Kilo", toolkitId: "default" },
    ]);
    current.product.toolkits = { toolkits: [
      { toolkitId: "default", label: "Default", lifecycleState: "active" },
      { toolkitId: "engineering", label: "Engineering", lifecycleState: "active" },
    ] };

    render(current);

    const list = nodes.get("#agent-list")!;
    const claudeToolkit = agentToolkit(list)!;
    const kiloToolkit = agentToolkit(list, "kilo")!;
    const repair = (agentId: string) => buttons(list).find((button) => button.dataset.agentAction === "repair" && button.dataset.agentId === agentId)!;
    claudeToolkit.value = "default";
    claudeToolkit.dispatchEvent({ type: "change" });
    expect(repair("claude-code").dataset.agentToolkitId).toBe("default");
    expect(kiloToolkit.value).toBe("default");
    expect(repair("kilo").dataset.agentToolkitId).toBe("default");
    kiloToolkit.value = "engineering";
    kiloToolkit.dispatchEvent({ type: "change" });
    expect(repair("claude-code").dataset.agentToolkitId).toBe("default");
    expect(repair("kilo").dataset.agentToolkitId).toBe("engineering");
  });
});
