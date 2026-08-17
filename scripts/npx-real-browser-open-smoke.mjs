import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertOwnedDirectory, removeOwnedDirectory, runOwnedCommand } from "./bounded-io.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const artifact = realpathSync(process.argv[2]);
const configuredAcceptance = process.env.ENCLAVIS_CONNECT_NPX_ACCEPTANCE_ROOT;
const ownsAcceptance = !configuredAcceptance;
const acceptance = assertOwnedDirectory(configuredAcceptance ?? mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-")), "enclavis-connect-npx-browser-");
const home = join(acceptance, "home");
const data = join(home, "Library/Application Support/Enclavis Connect");
const install = join(acceptance, "npm-install");
const socket = join(acceptance, "connectd.sock");
mkdirSync(home, { recursive: true });
mkdirSync(install, { recursive: true });
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
const cli = join(install, "node_modules/.bin/enclavis-connect");
const run = (file, args, options = {}) => runOwnedCommand(file, args, { cwd: root, env, maxBuffer: 32 * 1024 * 1024, timeoutMs: 15_000, gracefulMs: 1_000, hardMs: 1_000, label: `npx smoke command ${file} ${args.join(" ")}`, ...options });
let observer;
let primaryError;
try {
  await run("npm", ["install", "--ignore-scripts", "--prefix", install, artifact], { stdio: "pipe" });
  if (!existsSync(cli) || !lstatSync(cli).isSymbolicLink()) throw new Error("exact tarball did not install its public CLI");
  const output = await run("npx", ["--yes", "--package", artifact, "--", "enclavis-connect", "open"], { env: { ...env, npm_config_cache: join(acceptance, "npx-cache") } });
  const url = output.match(/https?:\/\/127\.0\.0\.1:\d+\/#ticket=[A-Za-z0-9_-]+/)?.[0];
  if (!url) throw new Error(`npx did not return a loopback browser capability URL: ${output.trim()}`);
  observer = await launchChromeObserver();
  const rendered = await navigateAndObserve(observer, url, ["connectd is healthy", "0 models · 0 tool sources", "0 models · 0 tools", "0 attached agents"]);
  const status = JSON.parse(await run(cli, ["status"]));
  if (status.database?.owner !== "connectd") throw new Error("real npx browser open did not leave the one connectd owner healthy");
  process.stdout.write(`${JSON.stringify({ schema: "NpxRealBrowserOpenSmokeV1", status: "pass", public_command: "npx --yes --package <exact-tgz> -- enclavis-connect open", default_browser_open_suppressed: process.env.ENCLAVIS_CONNECT_NO_BROWSER === "1", loopback_url_returned: true, browser_observer: observer.browser, rendered_projection: rendered.projection, rendered_text: rendered.text, status_snapshot: status, owner: status.database.owner })}\n`);
} catch (error) {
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
