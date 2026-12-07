import { afterEach, describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBrowserServer } from "../../packages/connect/src/internal/control/browser-server.js";
import { startControlServer } from "../../packages/connect/src/internal/control/control-server.js";
import { createGrantRegister } from "../../packages/connect/src/internal/agents/grants.js";
import { handleAgentApply, handleAgentPrepare, parseAgentCommand } from "../../packages/connect/src/internal/control/agent-commands.js";
import { validateOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import type { AgentAccess } from "../../packages/connect/src/agent-access/index.js";
import type { Connections } from "../../packages/connect/src/connections/index.js";
import type { AgentPlanV1, AgentResultV1, OwnerConfirmationV1 } from "../../packages/connect/src/contracts/types.js";
import { controlEndpoint } from "../../packages/connect/src/internal/control/control-client.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const step of cleanup.splice(0)) await step(); });

const plan: AgentPlanV1 = {
  schema: "AgentPlanV1",
  status: "ready",
  planId: "plan-1",
  planDigest: "a".repeat(64),
  command: { kind: "attach", agentId: "claude-code" },
  expiresAt: "2026-01-01T00:00:00.000Z",
  expectedGeneration: 0,
  nextGeneration: 1,
  expectedSourceDigest: "c".repeat(64),
  changeSummary: { redactedChanges: ["Sends Claude Code to Connect for models."] },
};

const applied: AgentResultV1 = { schema: "AgentResultV1", status: "applied", planId: "plan-1", planDigest: "a".repeat(64), currentGeneration: 1, verification: { modelCanary: "pass", mcpToolCanary: "pass" } };

/**
 * An AgentAccess that records what it was asked and answers at once.
 *
 * Nothing here attaches anything. What is under test is the boundary: which
 * request shapes become a command, and whether both transports make the same
 * command out of the same bytes.
 */
const stub = (options: { readonly delayMs?: number } = {}) => {
  const asked: Array<{ readonly kind: string; readonly value: unknown }> = [];
  const access: AgentAccess = {
    snapshot: async () => ({ schema: "AgentSnapshotV1", status: "empty", agents: [] }),
    prepare: async (command) => { asked.push({ kind: "prepare", value: command }); return plan; },
    apply: async (planId: string, confirmation: OwnerConfirmationV1) => {
      asked.push({ kind: "apply", value: { planId, confirmation } });
      if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      return applied;
    },
    recover: async () => undefined,
  } as unknown as AgentAccess;
  return { access, asked };
};

const body = (value: unknown): string => JSON.stringify(value);

describe("the one agent command boundary", () => {
  it("makes a command of the four kinds it knows and of nothing else", () => {
    for (const kind of ["attach", "attach_model", "repair", "detach"]) {
      expect(parseAgentCommand({ kind, agentId: "codex" })).toStrictEqual({ kind, agentId: "codex" });
    }
    expect(parseAgentCommand({ kind: "attach", agentId: "codex", toolkitId: "engineering" })).toStrictEqual({ kind: "attach", agentId: "codex", toolkitId: "engineering" });
    expect(parseAgentCommand({ kind: "repair", agentId: "codex", toolkitId: "engineering" })).toStrictEqual({ kind: "repair", agentId: "codex", toolkitId: "engineering" });
    // A shape it does not know is refused rather than guessed at.
    for (const value of [undefined, null, "attach", ["attach"], {}, { kind: "attach" }, { agentId: "codex" }, { kind: "remove", agentId: "codex" }, { kind: "attach", agentId: 7 }, { kind: "attach", agentId: "codex", toolkitId: "not a toolkit" }]) {
      expect(parseAgentCommand(value)).toBeUndefined();
    }
  });

  it("refuses a body it cannot read and passes on one it can", async () => {
    const { access, asked } = stub();
    expect(await handleAgentPrepare(access, "not json")).toMatchObject({ status: 400 });
    expect(await handleAgentPrepare(access, body({ kind: "remove", agentId: "codex" }))).toMatchObject({ status: 400 });
    expect(JSON.parse((await handleAgentPrepare(access, body({ kind: "attach", agentId: "claude-code" }))).body)).toStrictEqual(plan);
    expect(asked).toStrictEqual([{ kind: "prepare", value: { kind: "attach", agentId: "claude-code" } }]);

    expect(await handleAgentApply(access, body({ planId: "plan-1", planDigest: "a".repeat(64) }), "test")).toMatchObject({ status: 400 });
    expect(await handleAgentApply(access, body({ planId: "plan-1", planDigest: "a".repeat(64), decision: "maybe" }), "test")).toMatchObject({ status: 400 });
  });

  it("seals the owner's decision to the plan they were shown and to where they said it", async () => {
    const { access, asked } = stub();
    expect(JSON.parse((await handleAgentApply(access, body({ planId: "plan-1", planDigest: "a".repeat(64), decision: "approve" }), "desktop-window")).body)).toStrictEqual(applied);
    const confirmation = (asked[0]?.value as { readonly confirmation: OwnerConfirmationV1 }).confirmation;
    expect(confirmation.confirmationContext).toBe("desktop-window");
    expect(validateOwnerConfirmation(confirmation)).toBe(true);
    // The digest covers every field, so a decision cannot be moved to another
    // plan, another answer, or another place it was supposedly made.
    expect(validateOwnerConfirmation({ ...confirmation, planDigest: "b".repeat(64) })).toBe(false);
    expect(validateOwnerConfirmation({ ...confirmation, decision: "deny" })).toBe(false);
    expect(validateOwnerConfirmation({ ...confirmation, confirmationContext: "desktop-browser" })).toBe(false);
  });
});

const call = (origin: string, path: string, token: string | undefined, payload: unknown, timeoutMs: number): Promise<{ readonly status: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const raw = body(payload);
    const url = new URL(origin);
    const outgoing = httpRequest({
      host: url.hostname,
      port: url.port,
      path,
      method: "POST",
      timeout: timeoutMs,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(raw),
        host: url.host,
        origin,
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
    }, (response) => {
      let value = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { value += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: value }));
    });
    outgoing.on("error", reject);
    outgoing.on("timeout", () => { outgoing.destroy(new Error("the page waited longer than the test allows")); });
    outgoing.end(raw);
  });

describe("the browser transport of the agent command boundary", () => {
  const opened = async (access: AgentAccess) => {
    const empty = {} as never;
    const browser = await startBrowserServer(empty, empty, empty, access, empty);
    cleanup.push(() => browser.close());
    const ticket = browser.issueTicket();
    // The page carries its one-use ticket the way it carries every other
    // capability here, in the Authorization header.
    const session = await call(browser.origin, "/v1/ui/session", ticket.ticket, {}, 5_000);
    expect(session.status).toBe(200);
    return { browser, token: JSON.parse(session.body).token as string };
  };

  it("carries a command from the page and says where the owner answered", async () => {
    const { access, asked } = stub();
    const { browser, token } = await opened(access);
    // Attaching gives a harness power, so its yes takes the Connect window; the page is not the window.
    const refused = await call(browser.origin, "/v1/ui/action", token, { schema: "connect.control.v1", actionId: "agents.attach", operation: "commit", input: { planId: "plan-1", planDigest: "a".repeat(64), decision: "approve" } }, 5_000);
    expect(refused.status).toBe(403);
    // It also says which proof the page can bring: where the window runs, an ask the window answers.
    expect(JSON.parse(refused.body)).toStrictEqual({ error: "connect_window_required", proof: "ask" });
    const prepared = await call(browser.origin, "/v1/ui/action", token, { schema: "connect.control.v1", actionId: "agents.attach", operation: "prepare", input: { kind: "detach", agentId: "claude-code" } }, 5_000);
    expect(prepared.status).toBe(200);
    expect(JSON.parse(prepared.body)).toStrictEqual(plan);
    const answered = await call(browser.origin, "/v1/ui/action", token, { schema: "connect.control.v1", actionId: "agents.attach", operation: "commit", input: { planId: "plan-1", planDigest: "a".repeat(64), decision: "approve" } }, 5_000);
    expect(JSON.parse(answered.body)).toStrictEqual(applied);
    expect((asked[1]?.value as { readonly confirmation: OwnerConfirmationV1 }).confirmation.confirmationContext).toBe("desktop-browser");
  });

  it("will not open the agent surface to a page without a session", async () => {
    const { access } = stub();
    const { browser } = await opened(access);
    expect((await call(browser.origin, "/v1/ui/action", undefined, { schema: "connect.control.v1", actionId: "agents.attach", operation: "prepare", input: { kind: "attach", agentId: "claude-code" } }, 5_000)).status).toBe(401);
    expect((await call(browser.origin, "/v1/ui/action", undefined, { schema: "connect.control.v1", actionId: "agents.attach", operation: "commit", input: { planId: "plan-1", planDigest: "a".repeat(64), decision: "approve" } }, 5_000)).status).toBe(401);
  });

  it("keeps the connection while attaching takes longer than an ordinary exchange", async () => {
    // Attaching runs the agent's own binary twice. The ordinary idle clock is
    // five seconds, so without lifting it the page loses the connection while
    // the daemon is still working and can never say what happened.
    const { access } = stub({ delayMs: 7_000 });
    const { browser, token } = await opened(access);
    // A detach, whose yes the page may give, waits the same way as an attach in the window.
    expect((await call(browser.origin, "/v1/ui/action", token, { schema: "connect.control.v1", actionId: "agents.attach", operation: "prepare", input: { kind: "detach", agentId: "claude-code" } }, 5_000)).status).toBe(200);
    const answered = await call(browser.origin, "/v1/ui/action", token, { schema: "connect.control.v1", actionId: "agents.attach", operation: "commit", input: { planId: "plan-1", planDigest: "a".repeat(64), decision: "approve" } }, 30_000);
    expect(answered.status).toBe(200);
    expect(JSON.parse(answered.body)).toStrictEqual(applied);
  }, 40_000);

  it("waits the same way for a connection command, which is also a real call out", async () => {
    // Connecting a model probes the upstream over the network. That is not an
    // ordinary exchange either, and the installed window already waits for it.
    // The page must wait alike, or the same command answers on one surface and
    // is lost on the other.
    const { access } = stub();
    const slow: Connections = {
      prepare: async () => { await new Promise((resolve) => setTimeout(resolve, 7_000)); return { schema: "ConnectionPlanV1", status: "rejected", planId: "plan-2", reason: "unsupported_in_c0" }; },
    } as unknown as Connections;
    const empty = {} as never;
    const browser = await startBrowserServer(empty, empty, slow, access, empty);
    cleanup.push(() => browser.close());
    const ticket = browser.issueTicket();
    const token = JSON.parse((await call(browser.origin, "/v1/ui/session", ticket.ticket, {}, 5_000)).body).token as string;
    const answered = await call(browser.origin, "/v1/ui/action", token, { schema: "connect.control.v1", actionId: "connections.add", operation: "prepare", input: { kind: "add_model", provider: "openai", endpoint: "https://127.0.0.1:1/v1", credential: { kind: "none" } } }, 30_000);
    expect(answered.status).toBe(200);
    expect(JSON.parse(answered.body).reason).toBe("unsupported_in_c0");
  }, 40_000);
});

describe("the owner socket transport of the agent command boundary", () => {
  const socketed = async (access: AgentAccess) => {
    const home = mkdtempSync(join(tmpdir(), "connect-control-"));
    const socketPath = join(home, "connectd.sock");
    const empty = {} as never;
    const control = await startControlServer({ projection: empty, database: empty, browser: empty, connections: empty, agents: access, agent: empty, grants: empty, agentIds: ["test-agent"], socketPath });
    cleanup.push(async () => { await control.close(); rmSync(home, { recursive: true, force: true }); });
    return socketPath;
  };

  const overSocket = (socketPath: string, path: string, payload: unknown): Promise<{ readonly status: number; readonly body: string }> =>
    new Promise((resolve, reject) => {
      const raw = body(payload);
      const outgoing = httpRequest({ socketPath: controlEndpoint(socketPath), path, method: "POST", timeout: 5_000, headers: { host: "connectd", "content-type": "application/json", "content-length": Buffer.byteLength(raw) } }, (response) => {
        let value = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { value += chunk; });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: value }));
      });
      outgoing.on("error", reject);
      outgoing.on("timeout", () => { outgoing.destroy(new Error("the window waited longer than the test allows")); });
      outgoing.end(raw);
    });

  it("tells a command it could not read apart from a daemon that broke", async () => {
    // The page is told 400 for the one and 500 for the other. If the window is
    // told 400 for both, a daemon fault reaches the owner wearing the name of
    // their own mistake, and they go looking in the wrong place.
    const broken: AgentAccess = {
      prepare: async () => { throw new Error("settings could not be read"); },
      apply: async () => { throw new Error("settings could not be read"); },
    } as unknown as AgentAccess;
    const socketPath = await socketed(broken);
    const refused = await overSocket(socketPath, "/v1/control/action", { schema: "connect.control.v1", actionId: "agents.attach", operation: "prepare", input: { kind: "remove", agentId: "codex" } });
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.body).error).toBe("invalid_control_input");
    const broke = await overSocket(socketPath, "/v1/control/action", { schema: "connect.control.v1", actionId: "agents.attach", operation: "prepare", input: { kind: "attach", agentId: "codex" } });
    expect(broke.status).toBe(500);
    expect(JSON.parse(broke.body).error).toBe("internal_error");
    const applyBroke = await overSocket(socketPath, "/v1/control/action", { schema: "connect.control.v1", actionId: "agents.attach", operation: "commit", input: { planId: "plan-1", planDigest: "a".repeat(64), decision: "deny" } });
    expect(applyBroke.status).toBe(500);
    expect(JSON.parse(applyBroke.body).error).toBe("internal_error");
  });
});

describe("the owner's door answers what it cannot read", () => {
  it("refuses a browser receipt digest that is not a digest, and keeps serving", async () => {
    const home = mkdtempSync(join(tmpdir(), "connect-door-"));
    const socketPath = join(home, "connectd.sock");
    const empty = {} as never;
    const control = await startControlServer({ projection: empty, database: empty, browser: empty, connections: empty, agents: empty, agent: { origin: "http://127.0.0.1:65535" }, grants: createGrantRegister(), agentIds: [], socketPath });
    cleanup.push(async () => { await control.close().catch(() => undefined); rmSync(home, { recursive: true, force: true }); });

    const got = (path: string): Promise<number> => new Promise((resolve, reject) => {
      const outgoing = httpRequest({ socketPath: controlEndpoint(socketPath), path, method: "GET", timeout: 5_000, headers: { host: "connectd" } }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
      });
      outgoing.on("error", reject);
      outgoing.end();
    });

    // A half written escape is not a digest. Reading it must not be the way to
    // take the daemon down: what follows proves it is still answering.
    expect(await got("/v1/control/browser-receipt?ticket_sha256=%")).toBe(400);
    expect(await got("/v1/control/browser-receipt?ticket_sha256=%E0%A4%A")).toBe(400);
    expect(await got("/v1/control/browser-receipt?ticket_sha256=not-a-digest")).toBe(400);
    expect(await got("/nowhere")).toBe(404);
  });
});

describe("a pass belongs to one agent", () => {
  const served = async (attached = true, duringRead?: (register: ReturnType<typeof createGrantRegister>) => Promise<void> | void) => {
    const home = mkdtempSync(join(tmpdir(), "connect-grants-"));
    const socketPath = join(home, "connectd.sock");
    const empty = {} as never;
    const grants = createGrantRegister();
    // Only the part of agent access a pass depends on: whether the owner has
    // this agent attached right now, and for a launcher its attachment leaf.
    // Reading it takes time, and `duringRead` is what happens in that time.
    const agents = {
      isAttached: async () => { await duringRead?.(grants); return attached; },
      attachmentLeaf: async () => { await duringRead?.(grants); return attached ? { agentId: "test-agent" } : undefined; },
    } as never;
    const control = await startControlServer({ projection: empty, database: empty, browser: empty, connections: empty, agents, agent: { origin: "http://127.0.0.1:65535" }, grants, agentIds: ["test-agent"], socketPath });
    cleanup.push(async () => { await control.close().catch(() => undefined); rmSync(home, { recursive: true, force: true }); });
    return { socketPath, grants, control };
  };

  const asked = (socketPath: string, path: string): Promise<{ readonly status: number; readonly body: string }> =>
    new Promise((resolve, reject) => {
      const outgoing = httpRequest({ socketPath: controlEndpoint(socketPath), path, method: "POST", timeout: 5_000, headers: { host: "connectd" } }, (response) => {
        let value = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { value += chunk; });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: value }));
      });
      outgoing.on("error", reject);
      outgoing.end();
    });

  it("refuses to issue a pass that names no agent this daemon knows", async () => {
    const { socketPath } = await served();

    // No name at all, and a name that is not an agent here. Neither may hold a
    // pass: a pass belonging to nobody is one no detach could ever end.
    expect(await asked(socketPath, "/v1/control/grants")).toMatchObject({ status: 400 });
    expect(await asked(socketPath, "/v1/control/grants?agent=not-an-agent")).toMatchObject({ status: 400 });
    expect(await asked(socketPath, "/v1/control/grants/session")).toMatchObject({ status: 400 });
    expect(await asked(socketPath, "/v1/control/grants/session?agent=not-an-agent")).toMatchObject({ status: 400 });
  });

  it("stops when the owner asks, while an agent still holds a pass open", async () => {
    const { socketPath, control } = await served();

    // A held pass is a connection that stays open for as long as the agent
    // runs. Stopping must not wait for it: the owner asked the daemon to stop.
    const holding = new Promise<void>((resolve, reject) => {
      const call = httpRequest({ socketPath: controlEndpoint(socketPath), path: "/v1/control/grants/session?agent=test-agent", method: "POST", headers: { host: "connectd" } }, (answer) => {
        answer.setEncoding("utf8");
        answer.once("data", () => resolve());
      });
      call.on("error", reject);
      call.end();
    });
    await holding;

    const raced = await Promise.race([
      control.close().then(() => "stopped"),
      new Promise((resolve) => setTimeout(() => resolve("still running"), 3_000)),
    ]);
    expect(raced).toBe("stopped");
  });

  it("refuses a pass for an agent the owner has not attached", async () => {
    const { socketPath } = await served(false);

    // The agent is one this daemon knows and is not attached. A pass now would
    // hand straight back what a detach took away.
    expect(await asked(socketPath, "/v1/control/grants?agent=test-agent")).toMatchObject({ status: 400, body: JSON.stringify({ error: "agent_not_attached" }) });
    expect(await asked(socketPath, "/v1/control/grants/session?agent=test-agent")).toMatchObject({ status: 400, body: JSON.stringify({ error: "agent_not_attached" }) });
  });

  it("refuses a pass for an agent detached while the request was being answered", async () => {
    // The record says attached at the moment it is read, and the detach lands
    // inside that read. One reading cannot see it: the detach ends the agent's
    // passes after it puts the file back, so what the reader saw was true and
    // is not true any more.
    const { socketPath, grants } = await served(true, (register) => register.revokeFor("test-agent"));

    expect(await asked(socketPath, "/v1/control/grants?agent=test-agent")).toMatchObject({ status: 400, body: JSON.stringify({ error: "agent_not_attached" }) });
    expect(await asked(socketPath, "/v1/control/grants/session?agent=test-agent")).toMatchObject({ status: 400, body: JSON.stringify({ error: "agent_not_attached" }) });
    expect(grants.live()).toBe(0);
  });

  it("keeps no launcher's place for a caller that goes before its pass is minted", async () => {
    let arrived = (): void => undefined;
    const reading = new Promise<void>((resolve) => { arrived = resolve; });
    let finish = (): void => undefined;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const { socketPath, grants } = await served(true, async () => { arrived(); await held; });

    const call = httpRequest({ socketPath: controlEndpoint(socketPath), path: "/v1/control/grants/session?agent=test-agent", method: "POST", headers: { host: "connectd" } });
    call.on("error", () => undefined);
    call.end();
    await reading;
    // The launcher goes while the daemon is still reading the record. The pass
    // it asked for ends when its connection ends, and that has already
    // happened, so a pass minted now is one nobody ever gives back.
    call.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    finish();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(grants.live()).toBe(0);
  });

  it("issues a pass the agent it names can lose", async () => {
    const { socketPath, grants } = await served();

    const answer = await asked(socketPath, "/v1/control/grants?agent=test-agent");
    expect(answer.status).toBe(200);
    const { token } = JSON.parse(answer.body) as { token: string };
    expect(grants.holds(token)).toBe(true);

    grants.revokeFor("test-agent");
    expect(grants.holds(token)).toBe(false);
  });
});
