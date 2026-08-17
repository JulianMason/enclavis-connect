import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { ProductProjection } from "../projection/product-projection.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { controlSocketPath } from "./control-client.js";
import type { BrowserServer } from "./browser-server.js";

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

export const startControlServer = async (
  projection: ProductProjection,
  database: OwnerDatabase,
  browser: BrowserServer,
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
