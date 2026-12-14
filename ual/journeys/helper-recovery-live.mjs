import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";

export const title = "Retrieve a scratch MCP pass across restart and refuse it after detach";
export const loopbackOnly = true;
const agentId = "external-mcp-client";

// The commit delivers a pass once. Keep its output out of ctx.check and reports.
async function change(ctx, kind) {
  const action = async (op, data) => {
    const result = spawnSync(join(ctx.bin, "enclavis-connect"), ["control", "agents.attach", op, JSON.stringify(data), ...(op === "commit" ? ["--confirm"] : [])], { env: ctx.env, cwd: ctx.work, timeout: 30000 });
    if (result.status !== 0) fail(`Scratch ${kind} ${op} failed.`);
    try { return JSON.parse(result.stdout.toString()); } catch { fail(`Invalid ${kind} ${op} response.`); }
    finally { result.stdout.fill(0); }
  };
  const { planId, planDigest, attachmentMode } = await action("prepare", { kind, agentId });
  if (kind === "attach" && attachmentMode !== "mcp_only") fail("Expected a tools-only attachment.");
  return action("commit", { planId, planDigest, decision: "approve" });
}

export const steps = [{
  user: "Attach Other MCP app, fetch its pass, restart Connect, fetch again, detach and repeat.",
  see: "The helper returns the issued pass twice, then refuses the revoked generation with empty output.",
  run: async (ctx) => {
    if (ctx.env.ENCLAVIS_CONNECT_HEADLESS !== "on" || ctx.env.ENCLAVIS_CONNECT_DATA_DIR !== ctx.data || ctx.env.HOME !== ctx.home) fail("Expected isolated Connect.");
    const result = await change(ctx, "attach");
    if (!result.credential || !Number.isSafeInteger(result.currentGeneration)) fail("No issued pass.");
    const receipts = [];
    const check = (phase, allowed) => {
      const env = { ...ctx.env };
      delete env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE;
      const child = spawnSync(env.ENCLAVIS_CONNECT_SIDECAR, ["credential-helper", "--agent", agentId, "--generation", String(result.currentGeneration), "--socket", join(ctx.data, "connectd.sock")], { env, cwd: ctx.work, timeout: 8000 });
      const status = Number(child.stderr?.toString().match(/"status":(\d+)/)?.[1]);
      const matched = allowed ? child.stdout?.equals(Buffer.from(result.credential)) : child.stdout?.length === 0;
      child.stdout?.fill(0);
      if (!matched || status !== (allowed ? 200 : 404) || child.status !== (allowed ? 0 : 1)) fail(`Unexpected helper response at ${phase}.`);
      receipts.push({ phase, status, matched, exit: child.status });
    };
    try {
      check("issued", true);
      await ctx.stopConnect();
      await ctx.start();
      check("restart", true);
    } finally {
      if ((await change(ctx, "detach")).status !== "detached") fail("Scratch detach failed.");
    }
    check("revoked", false);
    return [ctx.save("issuance.json", JSON.stringify(receipts))];
  },
}];
