import { request } from "node:http";
import { join } from "node:path";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { dataDirectory } from "../persistence/owner-database.js";

export const controlSocketPath = (): string =>
  process.env.ENCLAVIS_CONNECT_SOCKET ??
  join(dataDirectory(), "connectd.sock");

export const requestStatus = (socketPath = controlSocketPath()): Promise<ControlStatusV1> =>
  new Promise((resolve, reject) => {
    const req = request({ socketPath, path: "/v1/control/status", method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) {
          reject(new Error(`connectd returned HTTP ${res.statusCode ?? 0}`));
          return;
        }
        try {
          resolve(JSON.parse(body) as ControlStatusV1);
        } catch {
          reject(new Error("connectd returned invalid status JSON"));
        }
      });
    });
    req.on("error", () => reject(new Error(`connectd is unavailable at ${socketPath}`)));
    req.end();
  });
