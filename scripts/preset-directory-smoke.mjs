import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestText } from "./bounded-io.mjs";
import { productStatus } from "./control-status.mjs";
import { launchChromeObserver, navigateAndObserve } from "./observe-public-ui.mjs";

const root = new URL("..", import.meta.url).pathname;
// macOS caps Unix-domain socket paths tightly. Keep this owned temporary root
// short so the smoke proves the package rather than failing before connectd can
// bind its socket.
const staging = mkdtempSync(join(tmpdir(), "ecpd-"));
const data = join(staging, "data");
const socket = join(data, "connectd.sock");
const sidecar = join(root, "artifacts/connectd-macos-arm64");
const env = { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket };
const daemon = spawn(sidecar, [], { cwd: staging, env, stdio: ["ignore", "pipe", "pipe"] });
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const eventually = async (operation, message, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await operation(); if (last) return last; } catch (error) { last = error; }
    await wait(100);
  }
  throw new Error(`${message}: ${last instanceof Error ? last.message : String(last)}`);
};
const control = (path, method = "GET") => requestText({ label: `preset directory ${method} ${path}`, timeoutMs: 2_000, requestOptions: { socketPath: socket, path, method } });
const status = () => productStatus({ requestText, socketPath: socket, label: "preset directory product status", timeoutMs: 2_000 });

let observer;
try {
  await eventually(async () => (await status()).status === 200, "packaged daemon did not start");
  const ticket = JSON.parse((await control("/v1/control/browser-ticket", "POST")).body);
  observer = await launchChromeObserver();
  await navigateAndObserve(observer, `${ticket.origin}/#ticket=${ticket.ticket}`, ["Connection directory"]);
  await eventually(async () => Number(await observer.cdp.evaluate('document.getElementById("tool-preset")?.options.length')) === 87, "directory records did not load into the public page");
  const selected = await observer.cdp.evaluate(`(() => {
    const picker = document.getElementById("tool-preset");
    const candidate = [...picker.options].find((option) => option.value === "openapi:petstore");
    if (!candidate || candidate.disabled) return JSON.stringify({ ok: false, reason: "Petstore preset is not selectable", found: Boolean(candidate), disabled: candidate?.disabled, option_count: picker.options.length, values: [...picker.options].map((option) => option.value + ":" + option.disabled).filter((value) => value.includes("petstore")) });
    picker.value = candidate.value;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    return JSON.stringify({ ok: true, protocol: document.getElementById("tool-protocol").value, source: document.getElementById("tool-source").value, name: document.getElementById("tool-name").value, summary: document.getElementById("tool-preset-summary").textContent });
  })()`);
  const populated = JSON.parse(selected);
  if (populated.ok !== true || populated.protocol !== "openapi" || populated.source !== "https://petstore3.swagger.io/api/v3/openapi.json" || populated.name !== "Petstore" || !populated.summary.includes("You still review and approve")) throw new Error(`preset did not populate the ordinary form: ${selected}`);
  await observer.cdp.evaluate('document.getElementById("tool-review")?.click()');
  await eventually(async () => await observer.cdp.evaluate('document.getElementById("tool-plan")?.hidden === false') === true, "preset review did not reach the ordinary connection plan");
  await observer.cdp.evaluate('document.getElementById("tool-approve")?.click()');
  await eventually(async () => await observer.cdp.evaluate('document.getElementById("tool-message")?.textContent?.includes("Connected. Your agents can use these tools.")') === true, "approved Petstore preset did not become a real connection", 60_000);
  const status = JSON.parse(await observer.cdp.evaluate(`(async () => {
    const response = await fetch("/v1/ui/status", { method: "POST", headers: { Authorization: "Bearer " + sessionStorage.getItem("enclavis-connect-session") } });
    return await response.text();
  })()`));
  const installed = status.product?.connections?.toolSources?.some((source) => source.protocol === "openapi" && source.label === "Petstore") === true;
  if (!installed) throw new Error("approved Petstore preset is absent from the public owner snapshot");
  console.log(JSON.stringify({ schema: "PresetDirectoryBrowserSmokeV1", status: "pass", source: "openapi:petstore", form: { protocol: populated.protocol, source: populated.source, name: populated.name }, public_snapshot: "Petstore" }));
} finally {
  await observer?.close().catch(() => undefined);
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolve) => daemon.once("exit", resolve)), wait(1_000)]);
  rmSync(staging, { recursive: true, force: true });
}
