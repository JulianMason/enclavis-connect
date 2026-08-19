import { createServer, type IncomingMessage, type Server } from "node:http";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { ProductProjection } from "../projection/product-projection.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { controlSocketPath } from "./control-client.js";
import type { BrowserServer } from "./browser-server.js";
import type { Connections } from "../../connections/index.js";
import { handleConnectionApply, handleConnectionPrepare, type CommandResponse } from "./connection-commands.js";

export interface ControlServer {
  readonly socketPath: string;
  readonly server: Server;
  close(): Promise<void>;
}

export const removeStaleControlSocket = (socketPath: string): void => {
  try { unlinkSync(socketPath); } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
};

export const createControlStatus = async (projection: ProductProjection, database: OwnerDatabase, browser: Pick<BrowserServer, "origin">): Promise<ControlStatusV1> => {
  const product = await projection.snapshot();
  if (!validateProductProjection(product)) throw new Error("daemon projection violated ProductProjectionV1 invariants");
  return { schema: "ControlStatusV1", product, database: { owner: "connectd", schemaVersion: database.schemaVersion }, credentialStore: inspectCredentialStore(), browser: { origin: browser.origin, transport: "authenticated-same-origin" } };
};

const maxCommandBytes = 8 * 1024;

/** Reads a bounded body. A caller that overruns the limit is disconnected, not buffered. */
const readCommandBody = (request: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let value = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    value += chunk;
    if (Buffer.byteLength(value) > maxCommandBytes) { request.destroy(); reject(new Error("request body exceeded 8 KiB")); }
  });
  request.on("end", () => resolve(value));
  request.on("error", reject);
});

export const startControlServer = async (
  projection: ProductProjection,
  database: OwnerDatabase,
  browser: BrowserServer,
  connections: Connections,
  socketPath = controlSocketPath(),
): Promise<ControlServer> => {
  const server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (req, res) => {
    if (req.method === "GET" && req.url === "/v1/control/status") {
      void createControlStatus(projection, database, browser).then((status) => {
        const body = `${JSON.stringify(status)}\n`;
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
      }).catch(() => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "projection_unavailable" }));
      });
      return;
    }
    if (req.method === "POST" && req.url === "/v1/control/browser-ticket") {
      const issued = browser.issueTicket();
      const body = `${JSON.stringify({ origin: browser.origin, ...issued })}\n`;
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }); res.end(body); return;
    }
    if (req.method === "GET" && req.url?.startsWith("/v1/control/browser-receipt?ticket_sha256=")) {
      const ticketSha256 = decodeURIComponent(req.url.slice("/v1/control/browser-receipt?ticket_sha256=".length));
      if (!/^[0-9a-f]{64}$/.test(ticketSha256)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "invalid_ticket_digest" })); return; }
      const body = `${JSON.stringify(browser.receiptStatus(ticketSha256))}\n`;
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }); res.end(body); return;
    }
    // The socket is mode 0600, so its only reachable caller is this user. That is
    // the same trust boundary as the credential store the daemon writes into, and
    // it is what lets the installed window act without a second secret.
    if (req.method === "POST" && (req.url === "/v1/control/connections/prepare" || req.url === "/v1/control/connections/apply")) {
      const apply = req.url.endsWith("/apply");
      void readCommandBody(req)
        .then((raw): Promise<CommandResponse> => apply ? handleConnectionApply(connections, raw, "desktop-window") : handleConnectionPrepare(connections, raw))
        .then((outcome) => {
          res.writeHead(outcome.status, { "content-type": "application/json", "content-length": Buffer.byteLength(outcome.body) });
          res.end(outcome.body);
        })
        .catch(() => {
          if (res.headersSent) return;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_connection_request" }));
        });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  server.headersTimeout = 3_000;
  server.requestTimeout = 5_000;
  server.maxHeadersCount = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  chmodSync(socketPath, 0o600);
  return {
    socketPath,
    server,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => {
      if (error) { reject(error); return; }
      if (existsSync(socketPath)) unlinkSync(socketPath);
      resolve();
    })),
  };
};
