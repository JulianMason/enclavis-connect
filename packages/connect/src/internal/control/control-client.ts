import { request } from "node:http";
import { join } from "node:path";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { dataDirectory } from "../persistence/owner-database.js";

export const controlSocketPath = (): string =>
  process.env.ENCLAVIS_CONNECT_SOCKET ??
  join(dataDirectory(), "connectd.sock");

export const requestStatus = (socketPath = controlSocketPath(), timeoutMs = 2_000): Promise<ControlStatusV1> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => { if (settled) return; settled = true; req.destroy(); reject(error); };
    const req = request({ socketPath, path: "/v1/control/status", method: "GET", timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; if (body.length > 1_048_576) fail(new Error("connectd status response exceeded 1 MiB")); });
      res.on("end", () => {
        if (settled) return;
        if (res.statusCode !== 200) {
          fail(new Error(`connectd returned HTTP ${res.statusCode ?? 0}`));
          return;
        }
        try {
          const value: unknown = JSON.parse(body);
          if (!value || typeof value !== "object" || !("product" in value) || !("browser" in value) || !validateProductProjection(value.product)) { fail(new Error("connectd returned invalid product projection")); return; }
          settled = true;
          resolve(value as ControlStatusV1);
        } catch {
          fail(new Error("connectd returned invalid status JSON"));
        }
      });
    });
    req.setTimeout(timeoutMs, () => fail(new Error(`connectd status timed out after ${timeoutMs}ms`)));
    req.on("error", () => fail(new Error(`connectd is unavailable at ${socketPath}`)));
    req.end();
  });

export const requestBrowserTicket = (socketPath = controlSocketPath(), timeoutMs = 2_000): Promise<{ origin: string; ticket: string }> => new Promise((resolve, reject) => {
  let settled = false;
  const fail = (error: Error): void => { if (!settled) { settled = true; req.destroy(); reject(error); } };
  const req = request({ socketPath, path: "/v1/control/browser-ticket", method: "POST", timeout: timeoutMs }, (res) => {
    let body = ""; res.setEncoding("utf8"); res.on("data", (chunk: string) => { body += chunk; if (body.length > 16_384) fail(new Error("browser ticket response exceeded limit")); });
    res.on("end", () => { if (settled) return; if (res.statusCode !== 200) { fail(new Error(`connectd returned HTTP ${res.statusCode ?? 0}`)); return; } try { const value = JSON.parse(body) as { origin?: unknown; ticket?: unknown }; if (typeof value.origin !== "string" || typeof value.ticket !== "string") throw new Error(); settled = true; resolve({ origin: value.origin, ticket: value.ticket }); } catch { fail(new Error("connectd returned invalid browser ticket")); } });
  });
  req.setTimeout(timeoutMs, () => fail(new Error(`connectd browser ticket timed out after ${timeoutMs}ms`)));
  req.on("error", () => fail(new Error(`connectd is unavailable at ${socketPath}`))); req.end();
});
