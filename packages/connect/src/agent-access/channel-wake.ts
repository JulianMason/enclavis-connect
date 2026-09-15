import { spawn } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import type { GrantRegister } from "../internal/agents/grants.js";
import { findLiveAttachment } from "../internal/persistence/attachment-store.js";
import type { AgentAttachmentLeafV1 } from "./index.js";

const channelArguments = (agentId: string, message: string, idempotencyKey: string): readonly string[] | undefined => {
  if (agentId === "opencode") return ["run", "--format", "json", message];
  if (agentId === "pi") return ["--no-session", "--no-builtin-tools", "--tools", "enclavis_connect_invoke", "--mode", "json", "--print", message];
  if (agentId === "kilo-code") return ["--print-logs", "--log-level", "ERROR", message];
  if (agentId === "kimi-code") return ["--prompt", message, "--output-format", "stream-json"];
  if (agentId === "hermes") return ["-z", message, "--toolsets", "enclavis-connect"];
  if (agentId === "openclaw") return ["agent", "--local", "--json", "--session-key", `agent:main:enclavis-connect-channel-${idempotencyKey.slice(0, 32)}`, "--message", message];
  if (agentId === "grok-build") return ["--no-auto-update", "-p", message, "--output-format", "json", "--always-approve"];
  if (agentId === "cursor-cli") return ["-p", "--output-format", "text", "--approve-mcps", "--trust", "--force", message];
  if (agentId === "droid") return ["--auto", "high", "--output-format", "json", message];
  return undefined;
};

/** AgentAccess owns the only portable Channel start; ChannelDelivery never launches a CLI itself. */
export const wakeCertifiedAgent = async (input: { readonly attachmentLeaf: (agentId: string, cwd?: string, supplied?: readonly string[]) => Promise<AgentAttachmentLeafV1 | undefined>; readonly grants: GrantRegister; readonly agentId: string; readonly attachmentGeneration: number; readonly message: string; readonly idempotencyKey: string }): Promise<{ readonly status: "completed"; readonly text: string } | { readonly status: "unsupported" | "failed"; readonly reason: string }> => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.idempotencyKey) || input.message.length === 0 || input.message.length > 12_000) return { status: "unsupported", reason: "agent_channel_wake_not_certified" };
  // Only the safe, version-gated adapters with documented non-interactive
  // forms enter this map. Protected active-user clients are deliberately absent.
  const supplied = channelArguments(input.agentId, input.message, input.idempotencyKey);
  if (supplied === undefined) return { status: "unsupported", reason: "agent_channel_wake_not_certified" };
  const leaf = await input.attachmentLeaf(input.agentId, undefined, supplied);
  if (leaf === undefined || leaf.attachmentGeneration !== input.attachmentGeneration) return { status: "unsupported", reason: "attachment_not_current" };
  const grant = input.grants.issue(input.agentId);
  try {
    const result = await new Promise<{ readonly code: number | null; readonly output: string }>((resolve) => {
      const child = spawn(leaf.executablePath, leaf.argv.slice(1), { cwd: leaf.cwd, env: { ...process.env, ...leaf.environment, ENCLAVIS_CONNECT_TOKEN: grant.token }, stdio: ["ignore", "pipe", "pipe"] });
      let output = ""; const receive = (value: Buffer) => { if (output.length < 16_384) output += value.toString("utf8").slice(0, 16_384 - output.length); };
      child.stdout.on("data", receive); child.stderr.on("data", receive);
      const timer = setTimeout(() => child.kill("SIGTERM"), 120_000); timer.unref();
      child.once("close", (code) => { clearTimeout(timer); resolve({ code, output: output.trim() }); });
      child.once("error", () => { clearTimeout(timer); resolve({ code: null, output: "" }); });
    });
    return result.code === 0 && result.output.length > 0 ? { status: "completed", text: result.output } : { status: "failed", reason: "agent_channel_wake_failed" };
  } finally { input.grants.revoke(grant.token); }
};

/** Refuses a stale Channel route before the certified agent launch can begin. */
export const wakeCurrentCertifiedAgent = (input: Parameters<typeof wakeCertifiedAgent>[0] & { readonly database: DatabaseSync; readonly toolkitId: string }): ReturnType<typeof wakeCertifiedAgent> => {
  const attachment = findLiveAttachment(input.database, input.agentId);
  if (attachment?.lifecycleState !== "attached" || attachment.generation !== input.attachmentGeneration || attachment.toolkitId !== input.toolkitId) return Promise.resolve({ status: "unsupported", reason: "attachment_policy_not_current" });
  return wakeCertifiedAgent(input);
};
