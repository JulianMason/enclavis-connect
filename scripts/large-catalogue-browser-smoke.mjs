import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestText } from "./bounded-io.mjs";
import { productStatus } from "./control-status.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const source = JSON.parse(readFileSync(`${root}/docs/source/c2-large-catalogue-sources.json`, "utf8")).sources[0];
if (source?.protocol !== "openapi" || typeof source.source !== "string" || !Number.isSafeInteger(source.operation_count)) throw new Error("invalid pinned large catalogue source");
const staging = mkdtempSync(join(tmpdir(), "eclc-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const sidecar = join(root, "artifacts/connectd-macos-arm64");
const daemon = spawn(sidecar, [], { cwd: staging, env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket }, stdio: ["ignore", "pipe", "pipe"] });
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const eventually = async (operation, message, timeoutMs = 120_000) => {
  const until = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < until) {
    try { latest = await operation(); if (latest) return latest; } catch (error) { latest = error; }
    await wait(100);
  }
  throw new Error(`${message}: ${latest instanceof Error ? latest.message : String(latest)}`);
};
const control = (path, method = "GET") => requestText({ label: `large catalogue ${method} ${path}`, timeoutMs: 2_000, requestOptions: { socketPath: socket, path, method } });
const status = () => productStatus({ requestText, socketPath: socket, label: "large catalogue product status", timeoutMs: 2_000 });

let observer;
try {
  await eventually(async () => (await status()).status === 200, "packaged daemon did not start");
  const ticket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
  observer = await launchChromeObserver();
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connect a tool source"]);
  await eventually(async () => Number(await observer.cdp.evaluate('document.getElementById("tool-preset")?.options.length')) === 87, "directory records did not load");
  await observer.cdp.evaluate(`(() => {
    document.getElementById("tool-protocol").value = ${JSON.stringify(source.protocol)};
    document.getElementById("tool-source").value = ${JSON.stringify(source.source)};
    document.getElementById("tool-name").value = "Microsoft Graph C2 catalogue";
    document.getElementById("tool-credential-kind").value = "none";
    document.getElementById("tool-review").click();
  })()`);
  await eventually(async () => await observer.cdp.evaluate('document.getElementById("tool-plan")?.hidden === false') === true, "Desktop did not show the review plan for the pinned source");
  const plan = JSON.parse(await observer.cdp.evaluate('JSON.stringify([...document.querySelectorAll("#tool-plan-changes li")].map((node) => node.textContent))'));
  if (!plan.some((line) => line.includes("Microsoft Graph C2 catalogue")) || !plan.some((line) => line.includes(source.source))) throw new Error("Desktop review plan did not describe the pinned source");
  await observer.cdp.evaluate('document.getElementById("tool-approve")?.click()');
  await eventually(async () => await observer.cdp.evaluate('document.getElementById("tool-message")?.textContent?.includes("Connected. Your agents can use these tools.")') === true, "approved large source did not settle", 180_000);
  await eventually(async () => await observer.cdp.evaluate(`document.getElementById("catalogue")?.textContent?.includes(${JSON.stringify(`${source.operation_count} tools`)})`) === true, "Desktop did not render the complete catalogue count", 30_000);
  console.log(JSON.stringify({ schema: "LargeCatalogueBrowserSmokeV1", status: "pass", source: source.id, operation_count: source.operation_count, source_sha256: source.source_sha256, ui: "reviewed-and-approved" }));
} finally {
  await observer?.close().catch(() => undefined);
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  rmSync(staging, { recursive: true, force: true });
}
