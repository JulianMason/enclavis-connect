import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestText, spawnOwnedChild, terminateOwnedChild } from "./bounded-io.mjs";
import { productStatus } from "./control-status.mjs";
import { launchChromeObserver, navigateAndObserve, observeUi, wait } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
const staging = mkdtempSync(join(tmpdir(), "ec-c2-remote-ui-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const sources = [
  { protocol: "openapi", source: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions-next/api.github.com/api.github.com.json", label: "GitHub OpenAPI 3.1" },
  { protocol: "openapi", source: "https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json", label: "GitHub OpenAPI 3.0" },
  { protocol: "graphql", source: "https://countries.trevorblades.com/", label: "Countries GraphQL" },
  { protocol: "mcp", source: "https://mcp.specification.website/mcp", label: "MCP Specification" },
  { protocol: "discovery", source: "https://www.googleapis.com/discovery/v1/apis/discovery/v1/rest", label: "Google API Discovery" },
  { protocol: "discovery", source: "https://www.googleapis.com/discovery/v1/apis/compute/v1/rest", label: "Google Compute Discovery" },
  { protocol: "website", source: "https://example.com", label: "Example governed website" },
];

const startDaemon = () => spawnOwnedChild(join(root, "artifacts/connectd-macos-arm64"), [], {
  label: "C2 remote Desktop smoke daemon",
  cwd: staging,
  env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket },
  stdio: ["ignore", "pipe", "pipe"],
});

let daemon = startDaemon();
const control = async (path, method = "GET") => {
  const answer = await requestText({ label: `C2 remote Desktop smoke ${method} ${path}`, timeoutMs: 2_000, requestOptions: { socketPath: socket, path, method } });
  if (answer.status !== 200) throw new Error(`${method} ${path} returned ${answer.status}`);
  return JSON.parse(answer.body);
};
const status = async () => {
  const answer = await productStatus({ requestText, socketPath: socket, label: "C2 remote Desktop smoke product status", timeoutMs: 2_000 });
  if (answer.status !== 200) throw new Error(`product status returned ${answer.status}`);
  return JSON.parse(answer.body);
};

const eventually = async (operation, message, timeoutMs = 60_000) => {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    try { latest = await operation(); if (latest !== undefined && latest !== false) return latest; } catch (error) { latest = error; }
    await wait(100);
  }
  throw new Error(`${message}: ${latest instanceof Error ? latest.message : String(latest)}`);
};

const numericToolCount = (projection) => {
  const match = /([0-9][0-9,]*)\s+tools/.exec(projection);
  return match === null ? undefined : Number(match[1].replaceAll(",", ""));
};

const stopDaemon = async () => {
  await terminateOwnedChild(daemon, { label: "C2 remote Desktop smoke daemon", gracefulMs: 1_000, hardMs: 1_000 });
};

let observer;
try {
  await eventually(async () => (await status()).database?.owner === "connectd", "packaged daemon did not start");
  const ticket = await control("/v1/control/browser-ticket", "POST");
  observer = await launchChromeObserver();
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connect a tool source"]);
  await eventually(async () => Number(await observer.cdp.evaluate("document.getElementById('tool-preset')?.options.length")) === 87, "Desktop did not finish loading the source directory");

  for (const source of sources) {
    await observer.cdp.evaluate(`(() => {
      const set = (id, value) => { document.getElementById(id).value = value; };
      set("tool-protocol", ${JSON.stringify(source.protocol)});
      set("tool-source", ${JSON.stringify(source.source)});
      set("tool-name", ${JSON.stringify(source.label)});
      set("tool-credential-kind", "none");
      document.getElementById("tool-credential-kind").dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById("tool-review").click();
    })()`);
    await eventually(async () => await observer.cdp.evaluate("document.getElementById('tool-plan')?.hidden === false") === true, `Desktop did not review ${source.label}`);
    await observer.cdp.evaluate("document.getElementById('tool-approve').click()");
    await eventually(async () => {
      const message = await observer.cdp.evaluate("document.getElementById('tool-message')?.textContent ?? ''");
      if (message.includes("Connected. Your agents can use these tools.")) return true;
      if (message.length > 0 && !message.startsWith("Saving")) throw new Error(message);
      return false;
    }, `Desktop did not connect ${source.label}`, 180_000);
  }

  const beforeRestart = await eventually(async () => {
    const ui = await observeUi(observer);
    const count = numericToolCount(ui.projection.catalogue);
    return count !== undefined && count >= 3_300 ? { ui, count } : undefined;
  }, "Desktop did not visibly render the complete remote catalogue");

  await stopDaemon();
  daemon = startDaemon();
  await eventually(async () => (await status()).database?.owner === "connectd", "packaged daemon did not restart");
  const restartTicket = await control("/v1/control/browser-ticket", "POST");
  await navigateAndObserve(observer, `${restartTicket.origin}/#ticket=${restartTicket.ticket}`, sources.map((source) => source.label));
  const afterRestart = await eventually(async () => {
    const ui = await observeUi(observer);
    const count = numericToolCount(ui.projection.catalogue);
    return count === beforeRestart.count ? { ui, count } : undefined;
  }, "Desktop did not retain the remote catalogue after restart");

  console.log(JSON.stringify({
    schema: "C2RemoteDesktopPackageSmokeV1",
    status: "pass",
    c2_live_claim: false,
    transport: "packaged Desktop UI and public upstreams",
    sources: sources.map(({ protocol, label }) => ({ protocol, label })),
    catalogue_tool_count: afterRestart.count,
    restart: "visible catalogue preserved",
  }));
} finally {
  await observer?.close().catch(() => undefined);
  await stopDaemon().catch(() => undefined);
  rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
