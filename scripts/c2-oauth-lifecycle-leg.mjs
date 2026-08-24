/** Run the real external-provider OAuth browser lifecycle smoke. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const smoke = new URL("./oauth-browser-lifecycle-smoke.mjs", import.meta.url).pathname;
export const oauthLifecycleRunnerCommand = [process.execPath, smoke];
export const oauthLifecycleEnvironment = (environment) => ({ ...environment, C2_LIVE_EXTERNAL_OAUTH: "1" });

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const provider = process.env.C2_LIVE_OAUTH_PROVIDER;
  const clientId = process.env.C2_LIVE_OAUTH_CLIENT_ID;
  if (provider !== "google-oauth-v2" && provider !== "microsoft-graph-v1") {
    process.stdout.write(`${JSON.stringify({ status: "blocked", reason: "external OAuth lifecycle requires C2_LIVE_OAUTH_PROVIDER=google-oauth-v2 or microsoft-graph-v1" })}\n`);
  } else if (Object.prototype.toString.call(clientId) !== "[object String]" || clientId.trim().length === 0) {
    process.stdout.write(`${JSON.stringify({ status: "blocked", reason: "external OAuth lifecycle requires the public client ID in C2_LIVE_OAUTH_CLIENT_ID" })}\n`);
  } else {
  try {
    const result = await execFileAsync(process.execPath, [smoke], { cwd: process.env.C2_LIVE_REPOSITORY_ROOT, env: oauthLifecycleEnvironment(process.env), timeout: Number(process.env.C2_LIVE_LEG_TIMEOUT_MS ?? 30 * 60 * 1_000), maxBuffer: 512 * 1024 });
    process.stdout.write(result.stdout);
  } catch (error) {
    process.stderr.write(error?.code === "ETIMEDOUT" ? "external OAuth lifecycle smoke exceeded its bounded timeout\n" : "external OAuth lifecycle smoke failed; see the bounded runner reason\n"); process.exitCode = 1;
  }
  }
}
