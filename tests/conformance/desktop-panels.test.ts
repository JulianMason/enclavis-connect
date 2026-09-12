import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createPolicyExplanationPanel, render } from "../../apps/desktop/src/render.js";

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
  reset: () => void;
  href: string;
  removeAttribute: (name: string) => void;
  children: Fake[];
  listeners: Map<string, (event: unknown) => void>;
  listenerHistory: Map<string, Array<(event: unknown) => void>>;
  append: (...kids: Fake[]) => void;
  replaceChildren: (...kids: Fake[]) => void;
  after: (...kids: Fake[]) => void;
  before: (...kids: Fake[]) => void;
  querySelector: (selector: string) => Fake | undefined;
  querySelectorAll: (selector: string) => Fake[];
  setAttribute: (name: string, value: string) => void;
  addEventListener: (name: string, handler: (event: unknown) => void) => void;
  dispatchEvent: (event: { type?: string; target?: { closest: (selector: string) => Fake | undefined } }) => boolean;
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
    reset: () => { node.value = ""; },
    href: "",
    children: [],
    listeners: new Map(),
    listenerHistory: new Map(),
    append: (...kids) => { node.children.push(...kids); },
    replaceChildren: (...kids) => { node.children = [...kids]; },
    after: () => undefined,
    before: () => undefined,
    querySelector: (selector) => selector.startsWith("#") ? element(selector) : descendants(node).find((child) => child.tagName === selector),
    querySelectorAll: (selector) => descendants(node).filter((child) => child.tagName === selector),
    setAttribute: () => undefined,
    addEventListener: (name, handler) => { node.listeners.set(name, handler); node.listenerHistory.set(name, [...(node.listenerHistory.get(name) ?? []), handler]); },
    dispatchEvent: (event) => { const type = typeof event.type === "string" ? event.type : ""; node.listeners.get(type)?.(event); return true; },
    removeAttribute: (name) => { if (name === "href") node.href = ""; },
  };
  return node;
};

const selectors = [".dot", "#daemon-status", "#transport", "#runtime-identity", "#connections", "#catalogue", "#agents", "#stop", "#uninstall-preserve", "#uninstall-remove", "#agent-list", "#agent-toolkit", "#agent-plan", "#agent-plan-changes", "#agent-message", "#agent-approve", "#agent-cancel", "#policy-explanation-search", "#policy-explanation-agent", "#policy-explanation-source-label", "#policy-explanation-text", "#policy-explanation-submit", "#policy-explanation-message", "#policy-explanation-results", "#policy-explanation-next", "#policy-explanation-facts", "#policy-explanation-facts-list", "#connection-list", "#connection-plan", "#connection-plan-changes", "#connection-message", "#connection-approve", "#connection-cancel", "#add-model", "#model-provider", "#model-endpoint", "#model-name", "#model-key", "#model-review", "#model-plan", "#model-plan-changes", "#model-message", "#model-approve", "#model-cancel", "#package-install", "#package-source-kind", "#package-root", "#package-locator-field", "#package-locator", "#package-label", "#package-license", "#package-state", "#package-recovery-target", "#package-recovery-review", "#package-recovery-choice-field", "#package-recovery-choice", "#package-plan", "#package-plan-changes", "#package-message", "#package-approve", "#package-cancel", "#package-recipe", "#package-recipe-review", "#package-recipe-credential-kind", "#package-recipe-api-key-field", "#package-recipe-key", "#package-recipe-oauth-fields", "#package-recipe-oauth-provider", "#package-recipe-oauth-authorization-endpoint", "#package-recipe-oauth-token-endpoint", "#package-recipe-oauth-client-id", "#package-recipe-oauth-scopes", "#package-recipe-oauth-delivery-audience", "#package-recipe-plan", "#package-recipe-plan-changes", "#package-recipe-message", "#package-recipe-approve", "#package-recipe-cancel", "#add-tool", "#tool-provider-profile", "#tool-provider-profile-summary", "#tool-preset", "#tool-preset-summary", "#tool-protocol", "#tool-source", "#tool-name", "#tool-key", "#tool-credential-kind", "#tool-oauth-fields", "#tool-oauth-provider", "#tool-oauth-authorization-endpoint", "#tool-oauth-token-endpoint", "#tool-oauth-client-id", "#tool-oauth-scopes", "#tool-oauth-delivery-audience", "#tool-review", "#tool-plan", "#tool-plan-changes", "#tool-message", "#tool-approve", "#tool-cancel", "#tool-authorization", "#tool-authorization-link", "#tool-authorization-complete"];

const page = () => {
  const nodes = new Map(selectors.map((selector) => [selector, element(selector === "#agent-list" || selector === "#connection-list" ? "ul" : "div")]));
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

const isStatusCall = (name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => name === "connect_control" && args?.envelope?.actionId === "product.status" && args.envelope.operation === "query";
const isControlCall = (name: string, args: { envelope?: { actionId?: string; operation?: string } } | undefined, actionId: string, operation?: string) => name === "connect_control" && args?.envelope?.actionId === actionId && (operation === undefined || args.envelope.operation === operation);

const model = { connectionId: "model-1", authorityId: "local", provider: "ollama", label: "Ollama", enabled: true, generation: 1 };

const status = (agents: ReadonlyArray<ReturnType<typeof agent>>, models: ReadonlyArray<typeof model> = []) => ({
  product: {
    daemon: { status: "healthy", mode: agents.some((one) => one.attached) ? "active" : "empty", socketTransport: "unix-domain" },
    connections: { models, toolSources: [] },
    catalogue: { models: [], tools: [] },
    agentAccess: { agents },
  },
  database: { owner: "connectd" },
});

const agentStatus = (toolkitId: string) => {
  const current = status([{ ...agent(true, true), toolkitId }]);
  current.product.toolkits = { toolkits: [
    { toolkitId: "default", label: "Default", lifecycleState: "active" },
    { toolkitId: "engineering", label: "Engineering", lifecycleState: "active" },
  ] };
  return current;
};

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

describe("the Desktop source breadth path", () => {
  it("keeps source search wired through both Desktop hosts and the reviewed Package handoff", () => {
    const source = readFileSync(new URL("../../apps/desktop/src/app.js", import.meta.url), "utf8");
    expect(source).toContain('searchPackageSources: (input) => control("packages.sources", "query", input)');
    expect(source).toContain('searchPackageSources: (input) => invoke("connect_control", { envelope: { schema: "connect.control.v1", actionId: "packages.sources", operation: "query", input } })');
    expect(source).toContain('integrationSearchBox.placeholder = "Search published integration surfaces"');
    expect(source).toContain('source: "integrations"');
    expect(source).toContain('kind: "integrations_surface"');
    expect(source).toContain('textContent = "Review as Package"');
  });
});

describe("the agent panel", () => {
  afterEach(() => {
    vi.resetModules();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  const plan = { schema: "AgentPlanV1", status: "ready", planId: "plan-1", planDigest: "a".repeat(64), changeSummary: { redactedChanges: ["Sends Claude Code to Connect for models."] } };

  it("lets app mountPanel bind fresh Agent controls once per navigation", async () => {
    const first = page();
    const second = page();
    const third = page();
    for (const nodes of [first.nodes, second.nodes, third.nodes]) {
      nodes.delete("#agent-toolkit");
      nodes.get("#agent-list")!.before = (...kids) => {
        const selector = kids.flatMap((kid) => [kid, ...descendants(kid)]).find((kid) => kid.tagName === "select");
        if (selector) nodes.set("#agent-toolkit", selector);
      };
    }
    const dynamicPanels = element("#dynamic-panels");
    let mounted = false;
    let current = first.nodes;
    const agentSelectors = new Set(["#agent-list", "#agent-toolkit", "#agent-plan", "#agent-plan-generation", "#agent-plan-changes", "#agent-message", "#agent-approve", "#agent-cancel"]);
    Object.defineProperty(dynamicPanels, "innerHTML", { set: () => { mounted = true; } });
    const document = { ...first.document, createElement: (tagName: string) => { const node = element(tagName); node.querySelector = (selector) => element(selector); return node; }, querySelector: (selector: string) => selector === "#dynamic-panels" ? dynamicPanels : agentSelectors.has(selector) && !mounted ? undefined : current.get(selector) };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => {
      if (name !== "connect_control") return Promise.resolve();
      if (args?.envelope?.actionId === "product_state.get") return Promise.resolve({ generation: 0, state: { view: "agents" } });
      if (args?.envelope?.actionId === "product.status") return Promise.resolve(agentStatus("engineering"));
      if (args?.envelope?.actionId === "agents.attach" && args.envelope.operation === "prepare") return Promise.resolve({ ...plan, nextGeneration: 2, command: { kind: "repair", agentId: "claude-code", toolkitId: "engineering" } });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    const app = await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(first.nodes.get("#agent-toolkit")).toBeDefined();
    render(agentStatus("engineering"));
    let list = first.nodes.get("#agent-list")!;
    expect(list.listenerHistory.get("click")).toHaveLength(1);
    expect(agentToolkit(list)?.value).toBe("engineering");
    list.listeners.get("click")?.({ target: { closest: () => buttons(list).find((button) => button.dataset.agentAction === "repair") } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(first.nodes.get("#agent-plan")!.hidden).toBe(false);
    expect(invoke.mock.calls.find(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "agents.attach" && args.envelope.operation === "prepare")?.[1]).toMatchObject({ envelope: { input: { toolkitId: "engineering" } } });
    expect(invoke.mock.calls.filter(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "agents.attach" && args.envelope.operation === "prepare")).toHaveLength(1);

    current = second.nodes;
    mounted = false;
    app.mountPanel("agents");
    render(agentStatus("engineering"));
    list = second.nodes.get("#agent-list")!;
    expect(list.listenerHistory.get("click")).toHaveLength(1);
    const secondToolkit = agentToolkit(list)!;
    expect(secondToolkit.value).toBe("engineering");
    secondToolkit.value = "default";
    secondToolkit.dispatchEvent({ type: "change" });
    list.listeners.get("click")?.({ target: { closest: () => buttons(list).find((button) => button.dataset.agentAction === "repair") } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const prepares = () => invoke.mock.calls.filter(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "agents.attach" && args.envelope.operation === "prepare");
    expect(prepares()).toHaveLength(2);
    expect(prepares()[1]?.[1]).toMatchObject({ envelope: { input: { toolkitId: "default" } } });

    current = third.nodes;
    mounted = false;
    app.mountPanel("agents");
    render(agentStatus("default"));
    list = third.nodes.get("#agent-list")!;
    expect(list.listenerHistory.get("click")).toHaveLength(1);
    const thirdToolkit = agentToolkit(list)!;
    expect(thirdToolkit.value).toBe("default");
    thirdToolkit.value = "engineering";
    thirdToolkit.dispatchEvent({ type: "change" });
    list.listeners.get("click")?.({ target: { closest: () => buttons(list).find((button) => button.dataset.agentAction === "repair") } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prepares()).toHaveLength(3);
    expect(prepares()[2]?.[1]).toMatchObject({ envelope: { input: { toolkitId: "engineering" } } });
  });

  it("lets app mountPanel bind a fresh Toolkit form once per navigation", async () => {
    const first = page();
    const second = page();
    for (const selector of ["#toolkit-list", "#toolkit-form", "#toolkit-slug", "#toolkit-label", "#toolkit-default-action", "#toolkit-rules", "#toolkit-add-rule", "#toolkit-reset", "#toolkit-mode", "#toolkit-plan", "#toolkit-plan-changes", "#toolkit-approve", "#toolkit-cancel", "#toolkit-message"]) {
      first.nodes.set(selector, element(selector === "#toolkit-list" ? "ul" : selector === "#toolkit-form" ? "form" : "div"));
      second.nodes.set(selector, element(selector === "#toolkit-list" ? "ul" : selector === "#toolkit-form" ? "form" : "div"));
    }
    const dynamicPanels = element("#dynamic-panels");
    let mounted = false;
    let current = first.nodes;
    const toolkitSelectors = new Set(["#toolkit-list", "#toolkit-form", "#toolkit-slug", "#toolkit-label", "#toolkit-default-action", "#toolkit-rules", "#toolkit-add-rule", "#toolkit-reset", "#toolkit-mode", "#toolkit-plan", "#toolkit-plan-changes", "#toolkit-approve", "#toolkit-cancel", "#toolkit-message"]);
    Object.defineProperty(dynamicPanels, "innerHTML", { set: () => { mounted = true; } });
    const document = { ...first.document, createElement: (tagName: string) => { const node = element(tagName); node.querySelector = (selector) => element(selector); return node; }, querySelector: (selector: string) => selector === "#dynamic-panels" ? dynamicPanels : toolkitSelectors.has(selector) && !mounted ? undefined : current.get(selector) };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => {
      if (name !== "connect_control") return Promise.resolve();
      if (args?.envelope?.actionId === "product_state.get") return Promise.resolve({ generation: 0, state: { view: "toolkits" } });
      if (args?.envelope?.actionId === "product.status") return Promise.resolve({ ...status([]), product: { ...status([]).product, toolkits: { toolkits: [] } } });
      if (args?.envelope?.actionId === "toolkits.configure" && args.envelope.operation === "prepare") return Promise.resolve({ status: "ready", planId: "toolkit-plan", planDigest: "b".repeat(64), command: { kind: "create" } });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    const app = await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const submit = (form: Fake) => form.listeners.get("submit")?.({ preventDefault: () => undefined });
    let form = first.nodes.get("#toolkit-form")!;
    expect(form.listenerHistory.get("submit")).toHaveLength(1);
    submit(form);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.filter(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "toolkits.configure" && args.envelope.operation === "prepare")).toHaveLength(1);

    current = second.nodes;
    mounted = false;
    app.mountPanel("toolkits");
    form = second.nodes.get("#toolkit-form")!;
    expect(form.listenerHistory.get("submit")).toHaveLength(1);
    submit(form);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.filter(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "toolkits.configure" && args.envelope.operation === "prepare")).toHaveLength(2);
  });

  it("sends one answer for one plan, whichever button the owner reaches next", async () => {
    const { nodes, document } = page();
    let settle: (value: unknown) => void = () => undefined;
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([agent(true, false)]));
      if (name === "connect_control" && args?.envelope?.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.operation === "commit") return new Promise((resolve) => { settle = resolve; });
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
    expect(invoke.mock.calls.filter(([name, args]) => isControlCall(name, args, "agents.attach", "commit"))).toHaveLength(1);
    expect(invoke.mock.calls.find(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "agents.attach" && args.envelope.operation === "commit")?.[1]).toMatchObject({ envelope: { schema: "connect.control.v1", actionId: "agents.attach", operation: "commit", input: { decision: "approve" } } });

    settle({ schema: "AgentResultV1", status: "applied", planId: "plan-1", planDigest: "a".repeat(64), currentGeneration: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#agent-message")!.textContent).toContain("Claude Code is connected");
  });

  it("tells the owner how many times their agent is about to run", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string; input?: unknown } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([agent(true, false)]));
      if (name === "connect_control" && args?.envelope?.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.operation === "commit") return new Promise(() => undefined);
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
    // Model-first attachment runs exactly one native model canary. The UI must
    // not claim a tool check ran before the owner chose to add tools.
    expect(nodes.get("#agent-message")!.textContent).toContain("starts Claude Code once");
  });

  it("tells the owner whether a rolled-back attachment failed at the model or tool check", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { schema?: string; actionId?: string; operation?: string; input?: unknown } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([agent(true, false)]));
      if (name === "connect_control" && args?.envelope?.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.operation === "commit") return Promise.resolve({ schema: "AgentResultV1", status: "rolled_back", planId: "plan-1", planDigest: "a".repeat(64), reason: "mcp_canary_failed" });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const list = nodes.get("#agent-list")!;
    list.listeners.get("click")?.({ target: { closest: () => buttons(list)[1]! } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#agent-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#agent-message")!.textContent).toContain("tool check");
    expect(nodes.get("#agent-message")!.textContent).not.toContain("model check failed");
  });
});

describe("the connections panel", () => {
  afterEach(() => {
    vi.resetModules();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  const plan = { schema: "ConnectionPlanV1", status: "ready", planId: "plan-2", planDigest: "b".repeat(64), changeSummary: { redactedChanges: ["disconnect Ollama", "remove its API key from the macOS credential store"] } };

  it("carries the optional model API key through the one reviewed change", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { schema?: string; actionId?: string; operation?: string; input?: unknown } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([]));
      if (name === "connect_control" && args?.envelope?.actionId === "connections.add" && args.envelope.operation === "prepare") return Promise.resolve(plan);
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#model-provider")!.value = "opencode-zen";
    nodes.get("#model-endpoint")!.value = "https://opencode.ai/zen/v1";
    nodes.get("#model-name")!.value = "x-preview-f-free";
    nodes.get("#model-key")!.value = "owner-key";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    nodes.get("#add-model")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(invoke.mock.calls.find(([name, args]) => isControlCall(name, args, "connections.add", "prepare"))?.[1]).toStrictEqual({ envelope: { schema: "connect.control.v1", actionId: "connections.add", operation: "prepare", input: {
        kind: "add_model", provider: "opencode-zen", endpoint: "https://opencode.ai/zen/v1", label: "x-preview-f-free", modelKey: "x-preview-f-free", credential: { kind: "api_key", value: "owner-key" },
      } } });
    expect(nodes.get("#model-key")!.value).toBe("");
  });

  const opened = async (apply: () => Promise<unknown>) => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { schema?: string; actionId?: string; operation?: string; input?: unknown } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([], [model]));
      if (name === "connect_control" && args?.envelope?.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.operation === "commit") return apply();
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { nodes, invoke, list: nodes.get("#connection-list")! };
  };

  const click = async (node: Fake, event: unknown = {}) => {
    node.listeners.get("click")?.(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const connectionEvent = (button: Fake) => ({ target: { closest: (selector: string) => selector === "button[data-connection-id]" ? button : undefined } });

  it("ends the connection the owner pointed at, and calls it by the name they gave it", async () => {
    const { nodes, invoke, list } = await opened(() => Promise.resolve({ schema: "ConnectionResultV1", status: "applied", planId: "plan-2", planDigest: "b".repeat(64), currentGeneration: 2, currentStateDigest: "c".repeat(64) }));

    // The row says what the owner called it. The identifier is how Connect
    // names the row to itself, and is no use to them.
    const row = descendants(list).map((node) => node.textContent);
    expect(row).toContain("Ollama");
    expect(row.some((text) => text.includes("model-1"))).toBe(false);

    const button = buttons(list)[0]!;
    expect(button.textContent).toBe("Disconnect");
    await click(list, connectionEvent(button));
    expect(invoke.mock.calls.find(([name, args]) => isControlCall(name, args, "connections.disconnect", "prepare"))?.[1]).toStrictEqual({ envelope: { schema: "connect.control.v1", actionId: "connections.disconnect", operation: "prepare", input: { kind: "disconnect", connectionId: "model-1" } } });
    expect(nodes.get("#connection-plan")!.hidden).toBe(false);
    expect(descendants(nodes.get("#connection-plan-changes")!).map((node) => node.textContent)).toContain("disconnect Ollama");

    await click(nodes.get("#connection-approve")!);
    expect(nodes.get("#connection-message")!.textContent).toContain("Ollama is ended");
    expect(nodes.get("#connection-plan")!.hidden).toBe(true);
  });

  it("does not tell the owner their key is gone when it is still stored", async () => {
    const { nodes, list } = await opened(() => Promise.resolve({ schema: "ConnectionResultV1", status: "rejected", planId: "plan-2", reason: "apply_failed" }));
    await click(list, connectionEvent(buttons(list)[0]!));
    await click(nodes.get("#connection-approve")!);

    // The connection is over and the key may not be. A page that read this as
    // done would leave the owner believing Connect no longer holds it, and a
    // page that said the removal failed would claim more than connectd knows.
    const said = nodes.get("#connection-message")!.textContent;
    expect(said).toContain("could not confirm your key left the macOS keychain");
    expect(said).not.toContain("gone from the macOS keychain");
  });

  it("sends one answer for one plan, whichever button the owner reaches next", async () => {
    let settle: (value: unknown) => void = () => undefined;
    const { nodes, invoke, list } = await opened(() => new Promise((resolve) => { settle = resolve; }));
    await click(list, connectionEvent(buttons(list)[0]!));
    await click(nodes.get("#connection-approve")!);
    await click(nodes.get("#connection-cancel")!);
    expect(invoke.mock.calls.filter(([name, args]) => name === "connect_control" && args?.envelope?.operation === "commit")).toHaveLength(1);

    settle({ schema: "ConnectionResultV1", status: "applied", planId: "plan-2", planDigest: "b".repeat(64), currentGeneration: 2, currentStateDigest: "c".repeat(64) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#connection-message")!.textContent).toContain("Ollama is ended");
  });

  it("does not store or open a reauthorization result for another reviewed change", async () => {
    const { nodes, document } = page();
    const reauthorizable = { ...model, reauthorizable: true };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([], [reauthorizable]));
      if (name === "connect_control" && args?.envelope?.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.operation === "commit") return Promise.resolve({ schema: "ConnectionResultV1", status: "authorization_pending", planId: "other-plan", planDigest: "c".repeat(64), authorizationUrl: "https://accounts.example/wrong", operationId: "oauth-wrong", expiresAt: "2030-01-01T00:00:00.000Z" });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const list = nodes.get("#connection-list")!;
    list.listeners.get("click")?.(connectionEvent(buttons(list)[0]!));
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#connection-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#connection-plan")!.hidden).toBe(false);
  });

  it("sends the protocol the owner selected instead of silently treating every source as MCP", async () => {
    const { nodes, document } = page();
    const plan = { schema: "ConnectionPlanV1", status: "ready", planId: "plan-tool", planDigest: "d".repeat(64), changeSummary: { redactedChanges: ["add tool source Pet API"] } };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([]));
      if (name === "connect_control" && args?.envelope?.actionId === "connections.add_tool_source" && args.envelope.operation === "prepare") return Promise.resolve(plan);
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#tool-protocol")!.value = "openapi";
    nodes.get("#tool-credential-kind")!.value = "api_key";
    nodes.get("#tool-source")!.value = "https://api.example/openapi.json";
    nodes.get("#tool-name")!.value = "Pet API";
    nodes.get("#tool-key")!.value = "owner-key";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    nodes.get("#add-tool")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(invoke.mock.calls.find(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "connections.add_tool_source")?.[1]).toStrictEqual({ envelope: { schema: "connect.control.v1", actionId: "connections.add_tool_source", operation: "prepare", input: {
        kind: "add_tool_source",
        protocol: "openapi",
        source: "https://api.example/openapi.json",
        label: "Pet API",
        credential: { kind: "api_key", value: "owner-key" },
      } } });
  });

  it("fills Microsoft Graph's public profile but leaves the owner to provide a client ID", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#tool-provider-profile")!.value = "microsoft-graph-v1";
    nodes.get("#tool-provider-profile")!.listeners.get("change")?.({});
    expect(nodes.get("#tool-protocol")!.value).toBe("openapi");
    expect(nodes.get("#tool-source")!.value).toContain("microsoftgraph/msgraph-metadata/f54f11b60956ea7b185ca0447b2b80805836ec7b");
    expect(nodes.get("#tool-oauth-delivery-audience")!.value).toBe("https://graph.microsoft.com");
    expect(nodes.get("#tool-oauth-client-id")!.value).toBe("");
  });

  it("fills Google's public offline profile but leaves the owner to provide a client ID", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#tool-provider-profile")!.value = "google-oauth-v2";
    nodes.get("#tool-provider-profile")!.listeners.get("change")?.({});
    expect(nodes.get("#tool-protocol")!.value).toBe("discovery");
    expect(nodes.get("#tool-source")!.value).toBe("https://www.googleapis.com/discovery/v1/apis/oauth2/v2/rest");
    expect(nodes.get("#tool-oauth-authorization-endpoint")!.value).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(nodes.get("#tool-oauth-delivery-audience")!.value).toBe("https://www.googleapis.com");
    expect(nodes.get("#tool-oauth-client-id")!.value).toBe("");
  });

  it("keeps the approved OAuth plan while the owner completes the separate browser authorization", async () => {
    const { nodes, document } = page();
    const plan = { schema: "ConnectionPlanV1", status: "ready", planId: "plan-oauth", planDigest: "e".repeat(64), changeSummary: { redactedChanges: ["authorize Google in your system browser"] } };
    const invoke = vi.fn((name: string, args?: { envelope?: { schema?: string; actionId?: string; operation?: string; input?: unknown } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([]));
      if (name === "connect_control" && args?.envelope?.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.operation === "commit") return Promise.resolve({ schema: "ConnectionResultV1", status: "authorization_pending", planId: "plan-oauth", planDigest: "e".repeat(64), operationId: "oauth-1", authorizationUrl: "https://accounts.example/authorize?state=redacted", expiresAt: "2030-01-01T00:00:00.000Z" });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#tool-protocol")!.value = "discovery";
    nodes.get("#tool-credential-kind")!.value = "oauth";
    nodes.get("#tool-source")!.value = "https://www.googleapis.com/discovery/v1/apis/calendar/v3/rest";
    nodes.get("#tool-oauth-provider")!.value = "Google";
    nodes.get("#tool-oauth-authorization-endpoint")!.value = "https://accounts.example/authorize";
    nodes.get("#tool-oauth-token-endpoint")!.value = "https://accounts.example/token";
    nodes.get("#tool-oauth-client-id")!.value = "public-client";
    nodes.get("#tool-oauth-scopes")!.value = "calendar.readonly profile";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    nodes.get("#add-tool")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const prepared = invoke.mock.calls.find(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "connections.add_tool_source" && args.envelope.operation === "prepare");
    expect(prepared?.[1]).toMatchObject({ envelope: { input: { credential: { kind: "oauth", provider: "Google", scopes: ["calendar.readonly", "profile"] } } } });
    nodes.get("#tool-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(nodes.get("#tool-authorization")!.hidden).toBe(false);
    // The provider URL is held only in the event closure; the DOM carries a
    // canonical inert target and can never leak OAuth state through markup.
    expect(nodes.get("#tool-authorization-link")!.href).toBe("#");
    expect(nodes.get("#tool-message")!.textContent).toContain("system browser");
    expect(invoke.mock.calls.filter(([name, args]) => name === "connect_control" && args?.envelope?.operation === "commit")).toHaveLength(1);

    nodes.get("#tool-authorization-complete")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.filter(([name, args]) => name === "connect_control" && args?.envelope?.operation === "commit")).toHaveLength(2);
  });

  it("adopts and terminates a late OAuth result before a new review can replace it", async () => {
    const { nodes, document } = page();
    const firstPlan = { schema: "ConnectionPlanV1", status: "ready", planId: "plan-late", planDigest: "f".repeat(64), changeSummary: { redactedChanges: ["authorize the first source"] } };
    const secondPlan = { schema: "ConnectionPlanV1", status: "ready", planId: "plan-new", planDigest: "g".repeat(64), changeSummary: { redactedChanges: ["authorize the replacement source"] } };
    let prepareCount = 0;
    let resolveApproval: (value: unknown) => void = () => undefined;
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string; input?: { planId?: string; decision?: string } } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([]));
      if (name !== "connect_control") return Promise.resolve();
      const envelope = args?.envelope;
      if (envelope?.operation === "prepare") return Promise.resolve(prepareCount++ === 0 ? firstPlan : secondPlan);
      if (envelope?.operation === "commit" && envelope.input?.planId === firstPlan.planId && envelope.input?.decision === "approve") return new Promise((resolve) => { resolveApproval = resolve; });
      if (envelope?.operation === "commit" && envelope.input?.planId === firstPlan.planId && envelope.input?.decision === "deny") return Promise.resolve({ schema: "ConnectionResultV1", status: "rejected", planId: firstPlan.planId, reason: "owner_denied" });
      return Promise.resolve({ schema: "ConnectionResultV1", status: "authorization_pending", planId: secondPlan.planId, planDigest: secondPlan.planDigest, operationId: "oauth-new", authorizationUrl: "https://accounts.example/new", expiresAt: "2030-01-01T00:00:00.000Z" });
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#tool-protocol")!.value = "discovery";
    nodes.get("#tool-credential-kind")!.value = "oauth";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#add-tool")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#tool-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#tool-source")!.value = "https://replacement.example/openapi.json";
    nodes.get("#add-tool")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    resolveApproval({ schema: "ConnectionResultV1", status: "authorization_pending", planId: firstPlan.planId, planDigest: firstPlan.planDigest, operationId: "oauth-late", authorizationUrl: "https://accounts.example/late", expiresAt: "2030-01-01T00:00:00.000Z" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const commits = invoke.mock.calls.filter(([name, args]) => name === "connect_control" && args?.envelope?.operation === "commit");
    expect(commits.map(([, args]) => args?.envelope?.input?.decision)).toEqual(["approve", "deny"]);
    expect(commits[1]?.[1]).toMatchObject({ envelope: { input: { planId: firstPlan.planId, planDigest: firstPlan.planDigest } } });
    expect(prepareCount).toBe(2);
    expect(nodes.get("#tool-plan")!.hidden).toBe(false);
    expect(nodes.get("#tool-authorization")!.hidden).toBe(true);
  });

  it("serializes two rapid replacement reviews behind one owner denial", async () => {
    const { nodes, document } = page();
    const firstPlan = { schema: "ConnectionPlanV1", status: "ready", planId: "plan-rapid-first", planDigest: "h".repeat(64), changeSummary: { redactedChanges: ["authorize the first source"] } };
    const replacementPlan = { schema: "ConnectionPlanV1", status: "ready", planId: "plan-rapid-replacement", planDigest: "i".repeat(64), changeSummary: { redactedChanges: ["authorize the replacement source"] } };
    let prepareCount = 0;
    let resolveApproval: (value: unknown) => void = () => undefined;
    const invoke = vi.fn((name: string, args?: { envelope?: { operation?: string; input?: { planId?: string; decision?: string } } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([]));
      if (name === "connect_open_authorization") return Promise.resolve();
      const envelope = args?.envelope;
      if (envelope?.operation === "prepare") return Promise.resolve(prepareCount++ === 0 ? firstPlan : replacementPlan);
      if (envelope?.operation === "commit" && envelope.input?.planId === firstPlan.planId && envelope.input?.decision === "approve") return new Promise((resolve) => { resolveApproval = resolve; });
      if (envelope?.operation === "commit" && envelope.input?.planId === firstPlan.planId && envelope.input?.decision === "deny") return Promise.resolve({ schema: "ConnectionResultV1", status: "rejected", planId: firstPlan.planId, reason: "owner_denied" });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#tool-protocol")!.value = "discovery";
    nodes.get("#tool-credential-kind")!.value = "oauth";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#add-tool")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#tool-approve")!.listeners.get("click")?.({});
    nodes.get("#tool-source")!.value = "https://replacement.example/openapi.json";
    nodes.get("#add-tool")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    nodes.get("#add-tool")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    resolveApproval({ schema: "ConnectionResultV1", status: "authorization_pending", planId: firstPlan.planId, planDigest: firstPlan.planDigest, operationId: "oauth-rapid", authorizationUrl: "https://accounts.example/rapid", expiresAt: "2030-01-01T00:00:00.000Z" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const commits = invoke.mock.calls.filter(([calledName, calledArgs]) => calledName === "connect_control" && calledArgs?.envelope?.operation === "commit");
    const prepares = invoke.mock.calls.filter(([calledName, calledArgs]) => calledName === "connect_control" && calledArgs?.envelope?.operation === "prepare");
    expect(commits.map(([, calledArgs]) => calledArgs?.envelope?.input?.decision)).toEqual(["approve", "deny"]);
    expect(prepares).toHaveLength(2);
    expect(invoke.mock.calls.filter(([calledName]) => calledName === "connect_open_authorization")).toHaveLength(0);
  });
});

describe("the attached-agent policy explanation panel", () => {
  afterEach(() => {
    // SAFETY: this test suite installs the fake document on the global object and removes that exact property afterward.
    delete (globalThis as { document?: unknown }).document;
  });

  it("searches and pages the Catalogue, then explains the exact selected address", async () => {
    const { nodes, document } = page();
    // SAFETY: page() returns the fake document shape installed for this browser-surface test.
    (globalThis as { document?: unknown }).document = document;
    const address = { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 4, resourceKind: "tool", operationKey: "countries" } as const;
    const nextAddress = { ...address, operationKey: "books" };
    const first = { schema: "SearchPageV1", status: "ready", authorityRevision: 8, total: 2, nextCursor: "next", items: [{ address, label: "Countries", sourceLabel: "Source", description: "List countries" }] };
    const second = { schema: "SearchPageV1", status: "ready", authorityRevision: 8, total: 2, nextCursor: null, items: [{ address: nextAddress, label: "Books", sourceLabel: "Source", description: "Search books" }] };
    const explanation = { schema: "PolicyExplanationV1", status: "available", agentId: "agent-1", attachmentId: "attachment-1", attachmentGeneration: 3, catalogueRevision: 8, address, sourceLabel: "Source", operationKey: "countries", operationLabel: "Countries", operationDescription: "List countries", toolkitId: "review", toolkitGeneration: 7, toolkitLabel: "Review", visible: false, action: "block", toolkitAction: "block", sourceMinimum: "allow", effectiveReason: "toolkit", policySource: "matched_rule", matchedRule: { ruleId: "rule-1", action: "block", selector: { schema: "ToolkitSelectorV1", connectionId: "source", resourceKind: "tool", operationKey: { kind: "exact", value: "countries" } } }, requiredCapability: "financial", capabilityIncluded: false };
    type PolicySearchQuery = { readonly cursor?: string };
    const host = { searchCatalogue: vi.fn(async (query: PolicySearchQuery) => query.cursor ? second : first), explainPolicy: vi.fn(async () => explanation) };
    const panel = createPolicyExplanationPanel({ host, failureText: (error: Error) => error.message });
    panel.setAgents([{ agentId: "agent-1", displayName: "Agent One", attached: true, generation: 3 }]);
    nodes.get("#policy-explanation-agent")!.value = "agent-1";
    nodes.get("#policy-explanation-source-label")!.value = "Source";
    nodes.get("#policy-explanation-text")!.value = "countries";
    nodes.get("#policy-explanation-search")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.searchCatalogue).toHaveBeenCalledWith({ resourceKind: "tool", sourceLabel: "Source", text: "countries" });
    const results = nodes.get("#policy-explanation-results")!;
    const selectedButton = descendants(results).find((node) => node.dataset.policyResult === "0")!;
    expect(results.children.every((row) => row.children.every((child) => child.tagName !== "li"))).toBe(true);
    results.listeners.get("click")?.({ target: { closest: () => selectedButton } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.explainPolicy).toHaveBeenCalledWith({ agentId: "agent-1", address, catalogueRevision: 8 });
    const factText = nodes.get("#policy-explanation-facts-list")!.children.map((node) => node.textContent);
    expect(nodes.get("#policy-explanation-facts-list")!.children.every((fact) => fact.tagName === "li")).toBe(true);
    expect(factText).toContain("Effective reason: toolkit");
    expect(factText.some((value) => value.startsWith("Matched rule: rule-1 (block)"))).toBe(true);
    nodes.get("#policy-explanation-next")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.searchCatalogue).toHaveBeenCalledWith({ resourceKind: "tool", cursor: "next" });
  });

  it("clears a selected explanation when the attached agent generation changes", () => {
    const { nodes, document } = page();
    // SAFETY: page() returns the fake document shape installed for this browser-surface test.
    (globalThis as { document?: unknown }).document = document;
    const panel = createPolicyExplanationPanel({ host: { searchCatalogue: vi.fn(), explainPolicy: vi.fn() }, failureText: String });
    panel.setAgents([{ agentId: "agent-1", displayName: "Agent One", attached: true, generation: 1 }]);
    nodes.get("#policy-explanation-agent")!.value = "agent-1";
    nodes.get("#policy-explanation-facts")!.hidden = false;
    nodes.get("#policy-explanation-agent")!.dispatchEvent({ type: "change" });
    expect(nodes.get("#policy-explanation-facts")!.hidden).toBe(true);
  });

  it("fails visibly on an invalid Catalogue page instead of treating it as ready", async () => {
    const { nodes, document } = page();
    // SAFETY: page() returns the fake document shape installed for this browser-surface test.
    (globalThis as { document?: unknown }).document = document;
    const panel = createPolicyExplanationPanel({
      host: { searchCatalogue: vi.fn(async () => ({ schema: "SearchPageV1", status: "unexpected", items: [null], total: 1, authorityRevision: 4, nextCursor: null })), explainPolicy: vi.fn() },
      failureText: (error: Error) => error.message,
    });
    panel.setAgents([{ agentId: "agent-1", displayName: "Agent One", attached: true, generation: 1 }]);
    nodes.get("#policy-explanation-agent")!.value = "agent-1";
    nodes.get("#policy-explanation-search")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#policy-explanation-message")!.textContent).toBe("Catalogue search failed: Connect returned an invalid Catalogue page.");
    expect(nodes.get("#policy-explanation-results")!.children).toHaveLength(0);
  });

  it("discards an in-flight search when the SPA remounts the panel", async () => {
    const firstPage = page();
    // SAFETY: page() returns the fake document shape installed for this browser-surface test.
    (globalThis as { document?: unknown }).document = firstPage.document;
    type EmptySearchPage = { schema: "SearchPageV1"; status: "empty"; items: []; nextCursor: null; total: 0; authorityRevision: 0 };
    let resolveSearch: (value: EmptySearchPage) => void = () => undefined;
    const host = { searchCatalogue: vi.fn(() => new Promise<EmptySearchPage>((resolve) => { resolveSearch = resolve; })), explainPolicy: vi.fn() };
    const panel = createPolicyExplanationPanel({ host, failureText: (error: Error) => error.message });
    panel.setAgents([{ agentId: "agent-1", displayName: "Agent One", attached: true, generation: 1 }]);
    firstPage.nodes.get("#policy-explanation-agent")!.value = "agent-1";
    firstPage.nodes.get("#policy-explanation-search")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    const secondPage = page();
    // SAFETY: page() returns the fake document shape installed for this browser-surface test.
    (globalThis as { document?: unknown }).document = secondPage.document;
    panel.bind();
    resolveSearch({ schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, total: 0, authorityRevision: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(secondPage.nodes.get("#policy-explanation-results")!.children).toHaveLength(0);
    expect(secondPage.nodes.get("#policy-explanation-message")!.textContent).toBe("");
  });

  it("discards an in-flight explanation when the SPA remounts the panel", async () => {
    const firstPage = page();
    // SAFETY: page() returns the fake document shape installed for this browser-surface test.
    (globalThis as { document?: unknown }).document = firstPage.document;
    const address = { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 1, resourceKind: "tool", operationKey: "countries" } as const;
    const searchPage = { schema: "SearchPageV1", status: "ready", items: [{ address, label: "Countries", description: "List countries" }], nextCursor: null, total: 1, authorityRevision: 1 } as const;
    const explanation = { schema: "PolicyExplanationV1", status: "available", agentId: "agent-1", attachmentId: "attachment-1", attachmentGeneration: 1, catalogueRevision: 1, address, operationKey: "countries", operationLabel: "Countries", operationDescription: "List countries", toolkitId: "default", toolkitGeneration: 1, toolkitLabel: "Default", visible: true, action: "allow", toolkitAction: "allow", sourceMinimum: "allow", effectiveReason: "toolkit_and_source", policySource: "toolkit_default" } as const;
    let resolveExplain: (value: typeof explanation) => void = () => undefined;
    const host = { searchCatalogue: vi.fn(async () => searchPage), explainPolicy: vi.fn(() => new Promise<typeof explanation>((resolve) => { resolveExplain = resolve; })) };
    const panel = createPolicyExplanationPanel({ host, failureText: (error: Error) => error.message });
    panel.setAgents([{ agentId: "agent-1", displayName: "Agent One", attached: true, generation: 1 }]);
    firstPage.nodes.get("#policy-explanation-agent")!.value = "agent-1";
    firstPage.nodes.get("#policy-explanation-search")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const result = descendants(firstPage.nodes.get("#policy-explanation-results")!).find((node) => node.dataset.policyResult === "0")!;
    firstPage.nodes.get("#policy-explanation-results")!.listeners.get("click")?.({ target: { closest: () => result } });
    const secondPage = page();
    // SAFETY: page() returns the fake document shape installed for this browser-surface test.
    (globalThis as { document?: unknown }).document = secondPage.document;
    panel.bind();
    resolveExplain(explanation);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(secondPage.nodes.get("#policy-explanation-facts-list")!.children).toHaveLength(0);
    expect(secondPage.nodes.get("#policy-explanation-message")!.textContent).toBe("");
  });

  it("rejects an explanation whose operation identity differs from its address", async () => {
    const { nodes, document } = page();
    // SAFETY: page() returns the fake document shape installed for this browser-surface test.
    (globalThis as { document?: unknown }).document = document;
    const address = { schema: "ResourceAddressV1", authorityId: "local", connectionId: "source", connectionGeneration: 4, resourceKind: "tool", operationKey: "countries" } as const;
    const pageResult = { schema: "SearchPageV1", status: "ready", authorityRevision: 8, total: 1, nextCursor: null, items: [{ address, label: "Countries", description: "List countries" }] };
    const host = { searchCatalogue: vi.fn(async () => pageResult), explainPolicy: vi.fn(async () => ({ schema: "PolicyExplanationV1", status: "available", agentId: "agent-1", attachmentId: "attachment-1", attachmentGeneration: 1, catalogueRevision: 8, address, operationKey: "different", operationLabel: "Countries", operationDescription: "List countries", toolkitId: "default", toolkitGeneration: 1, toolkitLabel: "Default", visible: true, action: "allow", toolkitAction: "allow", sourceMinimum: "allow", effectiveReason: "toolkit_and_source", policySource: "toolkit_default" })) };
    const panel = createPolicyExplanationPanel({ host, failureText: (error: Error) => error.message });
    panel.setAgents([{ agentId: "agent-1", displayName: "Agent One", attached: true, generation: 1 }]);
    nodes.get("#policy-explanation-agent")!.value = "agent-1";
    nodes.get("#policy-explanation-search")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const result = descendants(nodes.get("#policy-explanation-results")!).find((node) => node.dataset.policyResult === "0")!;
    nodes.get("#policy-explanation-results")!.listeners.get("click")?.({ target: { closest: () => result } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#policy-explanation-message")!.textContent).toContain("Policy explanation failed: Connect returned policy facts for a different selection.");
  });
});

describe("the Package panel", () => {
  afterEach(() => {
    vi.resetModules();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
    delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  });

  it("prefills Microsoft Package scope hints but requires the owner's client ID", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    nodes.get("#package-recipe")!.value = JSON.stringify({ setupRequirement: "microsoft_graph_scope_consent", scopeHints: ["User.Read"] });
    nodes.get("#package-recipe")!.listeners.get("change")?.({});
    expect(nodes.get("#package-recipe-credential-kind")!.value).toBe("oauth");
    expect(nodes.get("#package-recipe-oauth-provider")!.value).toBe("Microsoft Graph");
    expect(nodes.get("#package-recipe-oauth-scopes")!.value).toBe("offline_access User.Read");
    expect(nodes.get("#package-recipe-oauth-client-id")!.value).toBe("");

    nodes.get("#package-recipe-review")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#package-recipe-message")!.textContent).toContain("client ID");
    expect(invoke.mock.calls.some(([name, args]) => name === "connect_control" && args?.envelope?.operation === "prepare")).toBe(false);
  });

  it("submits a Claude plugin as an absolute file source through Packages only", async () => {
    const { nodes, document } = page();
    const plan = { schema: "PackagePlanV1", status: "ready", planId: "package-plan", planDigest: "f".repeat(64), command: { kind: "install" }, manifest: { label: "Claude", revision: 1, license: "MIT", rootSha256: "a".repeat(64), contributions: [{ kind: "skill", name: "Example", files: [{ path: "SKILL.md", sha256: "b".repeat(64), size: 42, executable: true }] }, { kind: "connection_recipe", label: "Docs", protocol: "mcp" }, { kind: "engine_extension", agentId: "claude-code", agentVersion: "2.1.235", files: [{ path: "extension.json", sha256: "c".repeat(64), size: 7, executable: false }] }], unsupported: [{ kind: "hook", id: "hooks" }] } };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : name === "connect_control" && args?.envelope?.actionId === "packages.install" && args.envelope.operation === "prepare" ? Promise.resolve(plan) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#package-source-kind")!.value = "claude_plugin_directory";
    nodes.get("#package-root")!.value = "/tmp/claude-plugin";
    nodes.get("#package-label")!.value = "Claude";
    nodes.get("#package-license")!.value = "MIT";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-install")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.find(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "packages.install" && args.envelope.operation === "prepare")?.[1]).toMatchObject({ envelope: { actionId: "packages.install", operation: "prepare", input: { source: { kind: "claude_plugin_directory", rootPath: "/tmp/claude-plugin", locator: "file:///tmp/claude-plugin" } } } });
    expect(nodes.get("#package-plan")!.hidden).toBe(false);
    expect(nodes.get("#package-plan-changes")!.children.map((child) => child.textContent)).toEqual(expect.arrayContaining([`Portable Skill: Example; files: SKILL.md [${"b".repeat(64)}, 42 bytes; executable]; executable helpers: SKILL.md.`, "Required connection: Docs (mcp); inert until separate Connections approval.", `Engine extension for certified agent claude-code 2.1.235; files: extension.json [${"c".repeat(64)}, 7 bytes; non-executable]; executable helpers: none.`]));
  });

  it("does not call Packages for a relative Claude plugin path", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#package-source-kind")!.value = "claude_plugin_directory";
    nodes.get("#package-root")!.value = "relative/plugin";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-install")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#package-message")!.textContent).toContain("absolute local path");
  });

  it("sends only the external descriptor path through Packages", async () => {
    const { nodes, document } = page();
    const plan = { schema: "PackagePlanV1", status: "ready", planId: "external-plan", planDigest: "e".repeat(64), command: { kind: "install" }, manifest: { label: "External", revision: 1, license: "MIT", rootSha256: "a".repeat(64), contributions: [] } };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : name === "connect_control" && args?.envelope?.actionId === "packages.install" && args.envelope.operation === "prepare" ? Promise.resolve(plan) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#package-source-kind")!.value = "external_descriptor";
    nodes.get("#package-root")!.value = "/tmp/package.json";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-source-kind")!.listeners.get("change")?.({});
    nodes.get("#package-install")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.find(([name, args]) => isControlCall(name, args, "packages.install", "prepare"))?.[1]).toMatchObject({ envelope: { input: { source: { kind: "external_descriptor", descriptorPath: "/tmp/package.json" } } } });
    expect(invoke.mock.calls.find(([name, args]) => name === "connect_control" && JSON.stringify(args).includes("locator"))).toBeUndefined();
  });

  it("does not call Packages for a relative external descriptor path", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#package-source-kind")!.value = "external_descriptor";
    nodes.get("#package-root")!.value = "relative/package.json";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-install")!.listeners.get("submit")?.({ preventDefault: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#package-message")!.textContent).toContain("absolute local file path");
  });

  it("carries the owner's explicit same-generation recovery choice through Packages", async () => {
    const { nodes, document } = page();
    const plan = { schema: "PackagePlanV1", status: "ready", planId: "recover-plan", planDigest: "9".repeat(64), command: { kind: "recover", packageId: "example.package", revision: 2 }, manifest: { label: "Example Package", revision: 2, license: "MIT", rootSha256: "a".repeat(64), contributions: [] }, recoveryChoices: ["complete_original_generation", "rollback_original_generation"] };
    const recoverable = { packageId: "example.package", revision: 2, label: "Example Package", rootSha256: "a".repeat(64), desiredState: "enabled", lifecycleState: "recovery_required" };
    const initialStatus = status([]);
    const initial = { ...initialStatus, product: { ...initialStatus.product, packages: { packages: [recoverable] } } };
    const invoke = vi.fn((name: string, args?: { envelope?: { operation?: string } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(initial);
      if (name === "connect_control" && args?.envelope?.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.operation === "commit") return Promise.resolve({ schema: "PackageResultV1", status: "applied", planId: "recover-plan", packageId: "example.package", revision: 2, installationId: "installation-1", lifecycleState: "enabled" });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));

    nodes.get("#package-recovery-target")!.value = JSON.stringify({ packageId: "example.package", revision: 2 });
    nodes.get("#package-recovery-review")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.find(([name, args]) => isControlCall(name, args, "packages.install", "prepare"))?.[1]).toEqual({ envelope: { schema: "connect.control.v1", actionId: "packages.install", operation: "prepare", input: { kind: "recover", packageId: "example.package", revision: 2 } } });
    expect(nodes.get("#package-plan")!.hidden).toBe(false);
    expect(nodes.get("#package-recovery-choice-field")!.hidden).toBe(false);

    nodes.get("#package-recovery-choice")!.value = "rollback_original_generation";
    nodes.get("#package-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.find(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "packages.install" && args.envelope.operation === "commit")?.[1]).toEqual({ envelope: { schema: "connect.control.v1", actionId: "packages.install", operation: "commit", input: { planId: "recover-plan", planDigest: "9".repeat(64), decision: "approve", recoveryChoice: "rollback_original_generation" } } });
    expect(nodes.get("#package-message")!.textContent).toContain("recovery completed");
  });

  it("sends only an installed recipe reference to the separate Connections review", async () => {
    const { nodes, document } = page();
    const plan = { schema: "ConnectionPlanV1", status: "ready", planId: "recipe-plan", planDigest: "d".repeat(64), changeSummary: { redactedChanges: ["connect Docs"] } };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : name === "connect_control" && args?.envelope?.actionId === "packages.recipe" && args.envelope.operation === "prepare" ? Promise.resolve(plan) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#package-recipe")!.value = JSON.stringify({ packageId: "claude.example", revision: 1, contributionId: "connection-recipe-docs" });
    nodes.get("#package-recipe-credential-kind")!.value = "api_key";
    nodes.get("#package-recipe-key")!.value = "recipe-key";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-recipe-review")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.find(([name, args]) => isControlCall(name, args, "packages.recipe", "prepare"))?.[1]).toEqual({ envelope: { schema: "connect.control.v1", actionId: "packages.recipe", operation: "prepare", input: { packageId: "claude.example", revision: 1, contributionId: "connection-recipe-docs", credential: { kind: "api_key", value: "recipe-key" } } } });
    expect(nodes.get("#package-recipe-plan")!.hidden).toBe(false);
    nodes.get("#package-recipe-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.find(([name, args]) => name === "connect_control" && args?.envelope?.actionId === "connections.add_tool_source" && args.envelope.operation === "commit")?.[1]).toMatchObject({ envelope: { schema: "connect.control.v1", actionId: "connections.add_tool_source", operation: "commit", input: { planId: "recipe-plan", planDigest: "d".repeat(64), decision: "approve" } } });
  });

  it("does not open or display a mismatched Package Recipe OAuth result", async () => {
    const { nodes, document } = page();
    const plan = { schema: "ConnectionPlanV1", status: "ready", planId: "recipe-owned", planDigest: "3".repeat(64), changeSummary: { redactedChanges: ["connect the recipe"] } };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([]));
      if (name === "connect_control" && args?.envelope?.actionId === "packages.recipe" && args.envelope.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.actionId === "connections.add_tool_source" && args.envelope.operation === "commit") return Promise.resolve({ schema: "ConnectionResultV1", status: "authorization_pending", planId: "other-plan", planDigest: "4".repeat(64), authorizationUrl: "https://accounts.example/wrong" });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#package-recipe")!.value = JSON.stringify({ packageId: "claude.example", revision: 1, contributionId: "connection-recipe-docs" });
    nodes.get("#package-recipe-credential-kind")!.value = "api_key";
    nodes.get("#package-recipe-key")!.value = "recipe-key";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-recipe-review")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-recipe-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(invoke.mock.calls.some(([name]) => name === "connect_open_authorization")).toBe(false);
    expect(nodes.get("#package-recipe-message")!.textContent).toContain("Recovery is still available");
  });

  it("does not accept a terminal Package Recipe rejection for a different plan", async () => {
    const { nodes, document } = page();
    const plan = { schema: "ConnectionPlanV1", status: "ready", planId: "recipe-owned", planDigest: "3".repeat(64), changeSummary: { redactedChanges: ["connect the recipe"] } };
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => {
      if (isStatusCall(name, args)) return Promise.resolve(status([]));
      if (name === "connect_control" && args?.envelope?.actionId === "packages.recipe" && args.envelope.operation === "prepare") return Promise.resolve(plan);
      if (name === "connect_control" && args?.envelope?.actionId === "connections.add_tool_source" && args.envelope.operation === "commit") return Promise.resolve({ schema: "ConnectionResultV1", status: "rejected", planId: "different-plan", reason: "owner_denied" });
      return Promise.resolve();
    });
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#package-recipe")!.value = JSON.stringify({ packageId: "claude.example", revision: 1, contributionId: "connection-recipe-docs" });
    nodes.get("#package-recipe-credential-kind")!.value = "api_key";
    nodes.get("#package-recipe-key")!.value = "recipe-key";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-recipe-review")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-recipe-approve")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#package-recipe-message")!.textContent).toContain("Recovery is still available");
    expect(nodes.get("#package-recipe-plan")!.hidden).toBe(false);
  });

  it("drops a matching Package Recipe recovery record with an unsafe URL", async () => {
    const { nodes, document } = page();
    let removed = false;
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string } }) => name === "connect_control" && args?.envelope?.actionId === "product.status" ? Promise.resolve({ product: { connections: { pendingAuthorizations: [{ planId: "saved-plan", planDigest: "5".repeat(64), state: "authorization_pending" }] } } }) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    (globalThis as { sessionStorage?: Storage }).sessionStorage = {
      getItem: () => JSON.stringify({ planId: "saved-plan", planDigest: "5".repeat(64), authorizationUrl: "javascript:alert(1)" }),
      removeItem: () => { removed = true; },
      setItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    } as Storage;
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(removed).toBe(true);
    expect(nodes.get("#package-recipe-message")!.textContent).not.toContain("Authorization is still waiting");
  });

  it("does not silently downgrade an empty recipe API key to no credential", async () => {
    const { nodes, document } = page();
    const invoke = vi.fn((name: string, args?: { envelope?: { actionId?: string; operation?: string } }) => isStatusCall(name, args) ? Promise.resolve(status([])) : Promise.resolve());
    (globalThis as { document?: unknown }).document = document;
    (globalThis as { window?: unknown }).window = { __TAURI__: { core: { invoke } }, addEventListener: () => undefined };
    nodes.get("#package-recipe")!.value = JSON.stringify({ packageId: "claude.example", revision: 1, contributionId: "connection-recipe-docs" });
    nodes.get("#package-recipe-credential-kind")!.value = "api_key";
    await import("../../apps/desktop/src/app.js");
    await new Promise((resolve) => setTimeout(resolve, 0));
    nodes.get("#package-recipe-review")!.listeners.get("click")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(nodes.get("#package-recipe-message")!.textContent).toContain("Enter an API key");
  });
});
