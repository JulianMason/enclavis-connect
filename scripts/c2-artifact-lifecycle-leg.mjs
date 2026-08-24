/**
 * Concrete C2 artifact-lifecycle leg.
 *
 * The existing packaged browser smoke owns the real journey: Pi creates and
 * updates bytes, the packaged daemon is restarted, Pi reads the updated
 * version, and Pi tombstones it.  This small command only selects that
 * already-real path and forwards its observation to c2-live-leg.mjs.  It does
 * not manufacture a fact or alter the user's Pi configuration.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const smoke = new URL("./oauth-browser-lifecycle-smoke.mjs", import.meta.url).pathname;
const bounded = (value) => Object.prototype.toString.call(value) === "[object String]" ? value.trim().slice(-2_048) : "";

export const artifactLifecycleRunnerCommand = [process.execPath, smoke];
export const artifactLifecycleEnvironment = (environment) => ({
  ...environment,
  C2_LIVE_PI: "1",
  C2_LIVE_PI_ARTIFACTS: "1",
});

export const runArtifactLifecycleRunner = async (environment = process.env) => {
  const result = await execFileAsync(artifactLifecycleRunnerCommand[0], artifactLifecycleRunnerCommand.slice(1), {
    cwd: environment.C2_LIVE_REPOSITORY_ROOT,
    env: artifactLifecycleEnvironment(environment),
    timeout: Number(environment.C2_LIVE_LEG_TIMEOUT_MS ?? 30 * 60 * 1_000),
    maxBuffer: 512 * 1024,
  });
  return result.stdout;
};

if (process.argv[1] === new URL(import.meta.url).pathname) {
  try {
    process.stdout.write(await runArtifactLifecycleRunner());
  } catch (error) {
    const detail = bounded(error?.stderr) || bounded(error?.stdout);
    process.stderr.write(detail === "" ? "artifact lifecycle smoke failed\n" : `artifact lifecycle smoke failed: ${detail}\n`);
    process.exitCode = 1;
  }
}
