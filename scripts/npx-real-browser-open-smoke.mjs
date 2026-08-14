import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const artifact = realpathSync(process.argv[2]);
const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
const home = join(acceptance, "home");
const data = join(home, "Library/Application Support/Enclavis Connect");
const install = join(acceptance, "npm-install");
const socket = join(acceptance, "connectd.sock");
mkdirSync(home, { recursive: true });
mkdirSync(install, { recursive: true });
const env = { ...process.env, HOME: home, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
const cli = join(install, "node_modules/.bin/enclavis-connect");
const run = (file, args, options = {}) => execFileSync(file, args, { cwd: root, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options });
let observer;
try {
  run("npm", ["install", "--ignore-scripts", "--prefix", install, artifact], { stdio: "pipe" });
  if (!existsSync(cli) || !lstatSync(cli).isSymbolicLink()) throw new Error("exact tarball did not install its public CLI");
  const output = run("npx", ["--yes", "--package", artifact, "--", "enclavis-connect", "open"], { env: { ...env, npm_config_cache: join(acceptance, "npx-cache") } });
  const url = output.match(/https?:\/\/127\.0\.0\.1:\d+\/#ticket=[A-Za-z0-9_-]+/)?.[0];
  if (!url) throw new Error(`npx did not return a loopback browser capability URL: ${output.trim()}`);
  observer = await launchChromeObserver();
  const rendered = await navigateAndObserve(observer, url, ["connectd is healthy", "0 models · 0 tool sources", "0 models · 0 tools", "0 attached agents"]);
  const status = JSON.parse(run(cli, ["status"]));
  if (status.database?.owner !== "connectd") throw new Error("real npx browser open did not leave the one connectd owner healthy");
  process.stdout.write(`${JSON.stringify({ schema: "NpxRealBrowserOpenSmokeV1", status: "pass", public_command: "npx --yes --package <exact-tgz> -- enclavis-connect open", default_browser_opened: true, loopback_url_returned: true, browser_observer: observer.browser, rendered_projection: rendered.projection, rendered_text: rendered.text, owner: status.database.owner })}\n`);
} finally {
  if (observer) await observer.close().catch(() => undefined);
  if (existsSync(cli)) { try { run(cli, ["uninstall", "--remove"]); } catch {} }
  rmSync(acceptance, { recursive: true, force: true });
}
