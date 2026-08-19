import { afterEach, describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { startBrowserServer } from "../../packages/connect/src/internal/control/browser-server.js";
import { handleAgentApply, handleAgentPrepare, parseAgentCommand } from "../../packages/connect/src/internal/control/agent-commands.js";
import { validateOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import type { AgentAccess } from "../../packages/connect/src/agent-access/index.js";
import type { AgentPlanV1, AgentResultV1, OwnerConfirmationV1 } from "../../packages/connect/src/contracts/types.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const step of cleanup.splice(0)) await step(); });

const plan: AgentPlanV1 = {
  schema: "AgentPlanV1",
  status: "ready",
  planId: "plan-1",
  planDigest: "a".repeat(64),
  agentId: "claude-code",
  displayName: "Claude Code",
  kind: "attach",
  changes: ["Sends Claude Code to Connect for models."],
  expiresAt: "2026-01-01T00:00:00.000Z",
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
  it("makes a command of the three kinds it knows and of nothing else", () => {
    for (const kind of ["attach", "repair", "detach"]) {
      expect(parseAgentCommand({ kind, agentId: "codex" })).toStrictEqual({ kind, agentId: "codex" });
    }
    // A shape it does not know is refused rather than guessed at.
    for (const value of [undefined, null, "attach", ["attach"], {}, { kind: "attach" }, { agentId: "codex" }, { kind: "remove", agentId: "codex" }, { kind: "attach", agentId: 7 }]) {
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
    const prepared = await call(browser.origin, "/v1/ui/agents/prepare", token, { kind: "attach", agentId: "claude-code" }, 5_000);
    expect(prepared.status).toBe(200);
    expect(JSON.parse(prepared.body)).toStrictEqual(plan);
    const answered = await call(browser.origin, "/v1/ui/agents/apply", token, { planId: "plan-1", planDigest: "a".repeat(64), decision: "approve" }, 5_000);
    expect(JSON.parse(answered.body)).toStrictEqual(applied);
    expect((asked[1]?.value as { readonly confirmation: OwnerConfirmationV1 }).confirmation.confirmationContext).toBe("desktop-browser");
  });

  it("will not open the agent surface to a page without a session", async () => {
    const { access } = stub();
    const { browser } = await opened(access);
    expect((await call(browser.origin, "/v1/ui/agents/prepare", undefined, { kind: "attach", agentId: "claude-code" }, 5_000)).status).toBe(401);
    expect((await call(browser.origin, "/v1/ui/agents/apply", undefined, { planId: "plan-1", planDigest: "a".repeat(64), decision: "approve" }, 5_000)).status).toBe(401);
  });

  it("keeps the connection while attaching takes longer than an ordinary exchange", async () => {
    // Attaching runs the agent's own binary twice. The ordinary idle clock is
    // five seconds, so without lifting it the page loses the connection while
    // the daemon is still working and can never say what happened.
    const { access } = stub({ delayMs: 7_000 });
    const { browser, token } = await opened(access);
    const answered = await call(browser.origin, "/v1/ui/agents/apply", token, { planId: "plan-1", planDigest: "a".repeat(64), decision: "approve" }, 30_000);
    expect(answered.status).toBe(200);
    expect(JSON.parse(answered.body)).toStrictEqual(applied);
  }, 40_000);
});
