import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestText } from "./bounded-io.mjs";
import { productStatus } from "./control-status.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";
import { LATEST_SCHEMA_VERSION } from "./schema-version.mjs";

const root = new URL("..", import.meta.url).pathname;
const staging = mkdtempSync(join(tmpdir(), "ecoa-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const daemon = spawn(join(root, "artifacts/connectd-macos-arm64"), [], { cwd: staging, env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket }, stdio: ["ignore", "pipe", "pipe"] });
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const eventually = async (operation, message) => {
  const deadline = Date.now() + 20_000;
  let latest;
  while (Date.now() < deadline) {
    try { latest = await operation(); if (latest) return latest; } catch (error) { latest = error; }
    await wait(100);
  }
  throw new Error(`${message}: ${latest instanceof Error ? latest.message : String(latest)}`);
};
const control = (path, method = "GET") => requestText({ label: `OAuth audience ${method} ${path}`, timeoutMs: 2_000, requestOptions: { socketPath: socket, path, method } });
const status = () => productStatus({ requestText, socketPath: socket, label: "OAuth audience product status", timeoutMs: 2_000 });

let observer;
try {
  await eventually(async () => (await status()).status === 200, "packaged daemon did not start");
  const statusValue = JSON.parse((await status()).body);
  if (statusValue?.database?.schemaVersion !== LATEST_SCHEMA_VERSION) throw new Error(`packaged daemon schema was ${String(statusValue?.database?.schemaVersion)}, expected ${LATEST_SCHEMA_VERSION}`);
  const ticket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
  observer = await launchChromeObserver();
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connect a tool source"]);
  await eventually(async () => Number(await observer.cdp.evaluate('document.getElementById("tool-preset")?.options.length')) === 87, "public application did not finish initializing");
  const formState = await observer.cdp.evaluate(`(() => {
    document.getElementById("tool-provider-profile").value = "microsoft-graph-v1";
    document.getElementById("tool-provider-profile").dispatchEvent(new Event("change", { bubbles: true }));
    document.getElementById("tool-oauth-client-id").value = "owner-client";
    document.getElementById("tool-review").click();
    return JSON.stringify({ audience: document.getElementById("tool-oauth-delivery-audience")?.value, credential: document.getElementById("tool-credential-kind")?.value, source: document.getElementById("tool-source")?.value, message: document.getElementById("tool-message")?.textContent });
  })()`);
  if (JSON.parse(formState).audience !== "https://graph.microsoft.com" || !JSON.parse(formState).source.includes("microsoftgraph/msgraph-metadata/f54f11b60956ea7b185ca0447b2b80805836ec7b")) throw new Error(`public form did not apply the Microsoft Graph profile: ${formState}`);
  await eventually(async () => {
    const state = JSON.parse(await observer.cdp.evaluate('JSON.stringify({ hidden: document.getElementById("tool-plan")?.hidden, message: document.getElementById("tool-message")?.textContent })'));
    if (state.hidden !== false) throw new Error(JSON.stringify(state));
    return true;
  }, "OAuth audience review plan did not render");
  const changes = JSON.parse(await observer.cdp.evaluate('JSON.stringify([...document.querySelectorAll("#tool-plan-changes li")].map((node) => node.textContent))'));
  if (!changes.includes("send the OAuth grant only to https://graph.microsoft.com")) throw new Error(`review did not bind the delivery origin: ${JSON.stringify(changes)}`);
  console.log(JSON.stringify({ schema: "OAuthAudienceBrowserSmokeV1", status: "pass", schema_version: LATEST_SCHEMA_VERSION, delivery_audience: "https://graph.microsoft.com", ui: "reviewed-before-authorization" }));
} finally {
  await observer?.close().catch(() => undefined);
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  rmSync(staging, { recursive: true, force: true });
}
