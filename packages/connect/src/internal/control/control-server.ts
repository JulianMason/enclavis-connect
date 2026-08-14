import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { ProductProjection } from "../projection/product-projection.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { controlSocketPath } from "./control-client.js";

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

const statusFor = async (projection: ProductProjection, database: OwnerDatabase): Promise<ControlStatusV1> => {
  const product = await projection.snapshot();
  if (!validateProductProjection(product)) throw new Error("daemon projection violated ProductProjectionV1 invariants");
  return { schema: "ControlStatusV1", product, database: { owner: "connectd", schemaVersion: database.schemaVersion }, credentialStore: inspectCredentialStore() };
};

export const startControlServer = async (
  projection: ProductProjection,
  database: OwnerDatabase,
  socketPath = controlSocketPath(),
): Promise<ControlServer> => {
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/control/status") {
      void statusFor(projection, database).then((status) => {
        const body = `${JSON.stringify(status)}\n`;
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
      }).catch(() => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "projection_unavailable" }));
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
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
