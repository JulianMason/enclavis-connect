import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { assertOwnedDirectory, removeOwnedDirectory, requestText, runOwnedCommand } from "./bounded-io.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";
import { observePublicBrowserHandoff, openOwnedBrowserProjection } from "./c0-live.mjs";

const root = new URL("..", import.meta.url).pathname;
const artifact = realpathSync(process.argv[2]);
const configuredAcceptance = process.env.ENCLAVIS_CONNECT_NPX_ACCEPTANCE_ROOT;
const ownsAcceptance = !configuredAcceptance;
// macOS limits Unix-domain socket paths to roughly 104 bytes. The system
// per-user temporary directory is already long, so keep this disposable
// acceptance root shallow before adding `connectd.sock`.
const acceptance = assertOwnedDirectory(configuredAcceptance ?? mkdtempSync("/tmp/enclavis-connect-npx-browser-"), "enclavis-connect-npx-browser-");
const home = join(acceptance, "home");
const data = join(home, "Library/Application Support/Enclavis Connect");
const install = join(acceptance, "npm-install");
const socket = join(acceptance, "connectd.sock");
mkdirSync(home, { recursive: true });
mkdirSync(install, { recursive: true });
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket, ENCLAVIS_CONNECT_LAUNCH_LABEL: `com.enclavis.connect.test.npx-${process.pid}`, ENCLAVIS_CONNECT_C0_HANDOFF_RESULT_PATH: join(data, "c0-lifecycle-handoff.json"), CODEX_HOME: join(data, "agent-homes", "codex"), CLAUDE_CONFIG_DIR: join(data, "agent-homes", "claude"), PI_CODING_AGENT_DIR: join(data, "agent-homes", "pi"), OPENCODE_CONFIG: join(data, "agent-homes", "opencode", "opencode.json") };
const npmEnvironment = Object.fromEntries(Object.entries(env).filter(([key]) => !key.toLowerCase().startsWith("npm_config_")));
const cli = join(install, "node_modules/.bin/enclavis-connect");
const run = (file, args, options = {}) => runOwnedCommand(file, args, { cwd: root, env, maxBuffer: 32 * 1024 * 1024, timeoutMs: 15_000, gracefulMs: 1_000, hardMs: 1_000, label: `npx smoke command ${file} ${args.join(" ")}`, ...options });
let observer;
let primaryError;
try {
  await run("npm", ["install", "--ignore-scripts", "--prefix", install, artifact], { stdio: "pipe" });
  if (!existsSync(cli) || !lstatSync(cli).isSymbolicLink()) throw new Error("exact tarball did not install its public CLI");
  const publicHandoff = await observePublicBrowserHandoff({ open: () => run("npx", ["--yes", "--package", artifact, "--", "enclavis-connect", "open"], { env: { ...npmEnvironment, npm_config_cache: join(acceptance, "npx-cache") } }) });
  const issueOwnedTicket = async () => {
    const response = await requestText({ label: "npx issue owned browser projection ticket", timeoutMs: 2_000, requestOptions: { socketPath: socket, path: "/v1/control/browser-ticket", method: "POST" } });
    if (response.status !== 200) throw new Error(`connectd returned HTTP ${response.status}`);
    const value = JSON.parse(response.body);
    if (typeof value.origin !== "string" || typeof value.ticket !== "string" || !/^[0-9a-f]{64}$/.test(value.ticket_sha256) || typeof value.issued_at !== "string") throw new Error("connectd returned invalid owned browser ticket");
    return value;
  };
  const owned = await openOwnedBrowserProjection({ issue: issueOwnedTicket, launch: async () => { observer = await launchChromeObserver(); return observer; }, publicHandoffCompleted: true, navigate: (observed, url) => navigateAndObserve(observed, url, ["connectd is healthy", "0 models · 0 tool sources", "0 models · 0 tools", "0 attached agents"]) });
  observer = owned.observer;
  if (publicHandoff.receipt.ticket_sha256 === owned.ticket_sha256) throw new Error("V10 browser process separation: npx.public_handoff.ticket_sha256 differs from npx.owned_render_observation.ticket_sha256 observed=false expected=true");
  const rendered = owned.rendered;
  const status = JSON.parse(await run(cli, ["status"]));
  if (status.database?.owner !== "connectd") throw new Error("real npx browser open did not leave the one connectd owner healthy");
  const ownedRenderObservation = { status: "pass", browser: observer.browser, ticket_sha256: owned.ticket_sha256, isolated_profile: true, owned_child: true, child_pid: observer.child.pid, child_start_identity: observer.start_identity, rendered_projection: rendered.projection, rendered_text: rendered.text, status_snapshot: status, owner: status.database.owner };
  process.stdout.write(`${JSON.stringify({ schema: "NpxRealBrowserOpenSmokeV2", status: "pass", public_command: "npx --yes --package <exact-tgz> -- enclavis-connect open", public_handoff: { ...publicHandoff.receipt, redemption: { redeemed: true, session_issued: true, redeemed_at: publicHandoff.receipt.redeemed_at } }, owned_render_observation: ownedRenderObservation, rendered_projection: rendered.projection, rendered_text: rendered.text, status_snapshot: status, owner: status.database.owner })}\n`);
} catch (error) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
  console.error(`npx smoke failure: ${error instanceof Error ? error.message : String(error)}${cause ? `; cause: ${cause}` : ""}`);
  primaryError = error;
} finally {
  const cleanupErrors = [];
  if (observer) { try { await observer.close(); } catch (error) { cleanupErrors.push(error); } }
  if (existsSync(cli)) { try { await run(cli, ["uninstall", "--remove"]); } catch (error) { cleanupErrors.push(error); } }
  if (ownsAcceptance) { try { removeOwnedDirectory(acceptance, "enclavis-connect-npx-browser-"); } catch (error) { cleanupErrors.push(error); } }
  if (cleanupErrors.length) {
    const cleanupError = cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, "npx browser smoke cleanup failed");
    if (primaryError && typeof primaryError === "object") primaryError.cleanup_error = cleanupError;
    else throw new Error("npx browser smoke cleanup failed", { cause: cleanupError });
  }
}
if (primaryError) throw primaryError;
