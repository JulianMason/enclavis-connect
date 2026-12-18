import { request } from "node:http";
import { join } from "node:path";
import { fail } from "./scratch.mjs";

// The same control envelope as the CLI, without a shell, a listening API or a transcript.
export const scratchControl = (ctx, actionId, operation, input, confirm = false) => new Promise((resolve, reject) => {
  ctx.checkIsolation();
  if (ctx.env.ENCLAVIS_CONNECT_DATA_DIR !== ctx.data || ctx.data !== join(ctx.dir, "data")) fail("Expected the scratch owner socket.");
  const body = JSON.stringify({ schema: "connect.control.v1", actionId, operation, input });
  const req = request({ agent: false, socketPath: join(ctx.data, "connectd.sock"), path: "/v1/control/action", method: "POST",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...(confirm ? { "x-connect-confirm": "yes" } : {}) } }, res => {
    let text = "";
    res.setEncoding("utf8");
    res.on("data", chunk => { text += chunk; });
    res.on("error", reject).on("end", () => {
      if (res.statusCode !== 200) return reject(new Error(`${actionId} ${operation} returned HTTP ${res.statusCode}.`));
      try { resolve(JSON.parse(text)); } catch { reject(new Error(`${actionId} ${operation} did not return JSON.`)); }
    });
  });
  req.setTimeout(120_000, () => req.destroy(new Error(`${actionId} ${operation} timed out.`)));
  req.on("error", reject).end(body);
});

export const connectPrivateSource = async (ctx, name, input) => {
  const plan = await scratchControl(ctx, "connections.add", "prepare", input);
  if (!plan.planId || !plan.planDigest) fail(`Connect did not offer a plan for ${name}.`);
  const PLAN = JSON.stringify({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve" });
  const added = await ctx.check(name, 'enclavis-connect control connections.add commit "$PLAN" --confirm', [], { env: { PLAN } });
  if (JSON.parse(added.out).status !== "applied") fail(`Could not connect ${name}.`, added.path);
  return added;
};
