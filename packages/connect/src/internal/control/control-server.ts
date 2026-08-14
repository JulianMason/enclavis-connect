import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { ProductProjection } from "../projection/product-projection.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { controlSocketPath, requestStatus } from "./control-client.js";

export interface ControlServer {
  readonly socketPath: string;
  readonly server: Server;
  close(): Promise<void>;
}

const statusFor = (projection: ProductProjection, database: OwnerDatabase): ControlStatusV1 => ({
  schema: "ControlStatusV1",
  product: projection.snapshot(),
  database: { owner: "connectd", schemaVersion: database.schemaVersion },
  credentialStore: inspectCredentialStore(),
});

export const startControlServer = async (
  projection: ProductProjection,
  database: OwnerDatabase,
  socketPath = controlSocketPath(),
): Promise<ControlServer> => {
  if (existsSync(socketPath)) {
    try {
      await requestStatus(socketPath);
      throw new Error(`connectd is already running at ${socketPath}`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("connectd is already running")) throw error;
      unlinkSync(socketPath);
    }
  }
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/control/status") {
      const body = `${JSON.stringify(statusFor(projection, database))}\n`;
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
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
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
};
