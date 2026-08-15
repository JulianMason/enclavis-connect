import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CdpConnection } from "../../scripts/observe-public-ui.mjs";
import { removeOwnedDirectory, requestJson, runOwnedCommand, spawnOwnedChild, terminateOwnedChild } from "../../scripts/bounded-io.mjs";

class FakeWebSocket extends EventTarget {
  static instances: FakeWebSocket[] = [];
  readonly sent: string[] = [];
  readyState = 1;
  closed = false;

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
    setTimeout(() => this.dispatchEvent(new Event("open")), 0);
  }

  send(value: string) { this.sent.push(value); }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    queueMicrotask(() => this.dispatchEvent(new Event("close")));
  }

  fail() { this.dispatchEvent(new Event("error")); }

  receive(message: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
}

const connectFakeCdp = async (requestTimeoutMs = 100) => {
  FakeWebSocket.instances.length = 0;
  return new CdpConnection("ws://fake.test/devtools/page/test", { WebSocketClass: FakeWebSocket, requestTimeoutMs, connectTimeoutMs: 100 });
};

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  servers = [];
});

describe("bounded observer and owned-process I/O", () => {
  it("rejects a CDP request at its deadline and names the offending method", async () => {
    const cdp = await (await connectFakeCdp(25)).connect();
    await expect(cdp.send("Runtime.neverResponds")).rejects.toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "CDP method Runtime.neverResponds" });
    expect(FakeWebSocket.instances[0].closed).toBe(true);
  });

  it.each(["close", "error"] as const)("rejects every pending CDP call when the WebSocket %s", async (event) => {
    const cdp = await (await connectFakeCdp(1_000)).connect();
    const first = cdp.send("Page.first");
    const second = cdp.send("Runtime.second");
    if (event === "close") FakeWebSocket.instances[0].close(); else FakeWebSocket.instances[0].fail();
    await expect(first).rejects.toThrow("WebSocket");
    await expect(second).rejects.toThrow("WebSocket");
  });

  it("aborts a stalled HTTP JSON request and names its path", async () => {
    const server = createServer(() => undefined);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test HTTP server did not bind to a TCP port");
    await expect(requestJson({ port: address.port, path: "/json/hangs", timeoutMs: 25 })).rejects.toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "CDP HTTP GET /json/hangs" });
  });

  it("shuts down an owned Chrome observer child with SIGTERM then SIGKILL", async () => {
    const child = spawnOwnedChild(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore", label: "Chrome observer test child" });
    await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const result = await terminateOwnedChild(child, { label: "Chrome observer test child", gracefulMs: 25, hardMs: 100 });
    expect(result.escalated).toBe(true);
    expect(child.exitCode === null && child.signalCode === null).toBe(false);
  });

  it("enforces the npx smoke hard deadline and cleans its owned acceptance root", async () => {
    const acceptance = mkdtempSync(join(tmpdir(), "enclavis-connect-npx-browser-"));
    const marker = join(acceptance, "started.txt");
    const childCode = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    try {
      await expect(runOwnedCommand(process.execPath, ["-e", childCode, marker], { label: "npx smoke child", timeoutMs: 300, gracefulMs: 20, hardMs: 100, stdio: "ignore" })).rejects.toMatchObject({ code: "ERR_BOUNDED_TIMEOUT", label: "npx smoke child" });
      expect(existsSync(marker)).toBe(true);
      expect(Number(readFileSync(marker, "utf8"))).toBeGreaterThan(0);
    } finally {
      removeOwnedDirectory(acceptance, "enclavis-connect-npx-browser-");
    }
    expect(existsSync(acceptance)).toBe(false);
  });
});
