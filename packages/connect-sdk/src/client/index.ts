import { createHash } from "node:crypto";
import { request } from "node:http";
import type { JsonV1 } from "../contracts/types.js";

export type ProductControlOperationV1 = "discover" | "describe" | "query" | "validate" | "prepare" | "commit" | "inspect" | "resume" | "cancel" | "retry" | "present";

export interface ProductControlEnvelopeV1 {
  readonly schema: "connect.control.v1";
  readonly operation: ProductControlOperationV1;
  readonly actionId?: string;
  readonly input?: JsonV1;
}

export interface ProductControlDescriptorV1 {
  readonly actionId: string;
  readonly version: 1;
  readonly effect: "owner.query" | "owner.command" | "presentation.intent";
  readonly owner: string;
  readonly legalOperations: readonly ProductControlOperationV1[];
  readonly inputContract: string;
  readonly privacy: "public" | "sensitive";
  readonly readiness: "required" | "optional";
}

export interface ProductControlCompatibilityV1 {
  readonly schema: "ConnectProductControlCompatibilityV1";
  readonly contract: "connect.control.v1";
  readonly contractDigest: string;
  readonly releaseId: string;
  readonly capabilities: readonly string[];
}

export interface ProductControlDiscoveryV1 extends Omit<ProductControlCompatibilityV1, "schema"> {
  readonly schema: "ProductControlDiscoveryV1";
  readonly descriptors: readonly ProductControlDescriptorV1[];
}

const contractShape = Object.freeze({
  schema: "connect.control.v1",
  version: 1,
  operations: ["discover", "describe", "query", "validate", "prepare", "commit", "inspect", "resume", "cancel", "retry", "present"],
  transport: { kind: "unix_http", path: "/v1/control/action", maxRequestBytes: 8192 },
});
const requiredCapabilities = Object.freeze(["c3.local", "c3h.workbench"]);

export const productControlContractDigestV1 = createHash("sha256").update(JSON.stringify(contractShape)).digest("hex");

export const connectProductControlCompatibilityV1: ProductControlCompatibilityV1 = Object.freeze({
  schema: "ConnectProductControlCompatibilityV1",
  contract: "connect.control.v1",
  contractDigest: productControlContractDigestV1,
  releaseId: "0.1.0-c4.0",
  capabilities: Object.freeze(["c3.local", "c3h.workbench", "c4.remote-authority"]),
});

export interface ConnectClientOptions {
  /** Exact connectd Unix socket. Callers choose it; the SDK reads no ambient product state. */
  readonly socketPath: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface ProductControlClient {
  request(envelope: ProductControlEnvelopeV1): Promise<JsonV1>;
  discover(): Promise<ProductControlDiscoveryV1>;
}

export interface ConnectClient {
  /** The only root capability. Domain ownership remains behind Product Control. */
  control(): ProductControlClient;
}

export class ConnectProductControlError extends Error {
  constructor(readonly code: "invalid_options" | "invalid_envelope" | "transport_error" | "timeout" | "response_too_large" | "invalid_response" | "compatibility_mismatch" | "request_rejected", readonly status?: number) {
    super(code);
    this.name = "ConnectProductControlError";
  }
}

const operations = new Set<ProductControlOperationV1>(contractShape.operations as readonly ProductControlOperationV1[]);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && Object.prototype.toString.call(value) === "[object Object]";
const isJson = (value: unknown): value is JsonV1 => value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || Array.isArray(value) && value.every(isJson) || isRecord(value) && Object.values(value).every(isJson);
const validEnvelope = (value: ProductControlEnvelopeV1): boolean => value.schema === "connect.control.v1" && operations.has(value.operation) && (value.actionId === undefined || typeof value.actionId === "string" && value.actionId.length > 0 && value.actionId.length <= 256) && (value.input === undefined || isJson(value.input));

const decodeDiscovery = (value: JsonV1): ProductControlDiscoveryV1 | undefined => {
  if (!isRecord(value) || value.schema !== "ProductControlDiscoveryV1" || value.contract !== "connect.control.v1" || typeof value.contractDigest !== "string" || typeof value.releaseId !== "string" || !Array.isArray(value.capabilities) || !value.capabilities.every((item) => typeof item === "string") || !Array.isArray(value.descriptors)) return undefined;
  const descriptors: ProductControlDescriptorV1[] = [];
  for (const item of value.descriptors) {
    if (!isRecord(item) || typeof item.actionId !== "string" || item.version !== 1 || !["owner.query", "owner.command", "presentation.intent"].includes(String(item.effect)) || typeof item.owner !== "string" || !Array.isArray(item.legalOperations) || !item.legalOperations.every((operation) => typeof operation === "string" && operations.has(operation as ProductControlOperationV1)) || typeof item.inputContract !== "string" || !["public", "sensitive"].includes(String(item.privacy)) || !["required", "optional"].includes(String(item.readiness))) return undefined;
    descriptors.push(item as unknown as ProductControlDescriptorV1);
  }
  return { schema: "ProductControlDiscoveryV1", contract: "connect.control.v1", contractDigest: value.contractDigest, releaseId: value.releaseId, capabilities: value.capabilities as string[], descriptors };
};

const sameCompatibility = (actual: ProductControlDiscoveryV1): boolean => actual.contractDigest === connectProductControlCompatibilityV1.contractDigest && actual.releaseId === connectProductControlCompatibilityV1.releaseId && requiredCapabilities.every((capability) => actual.capabilities.includes(capability));

const exchange = (socketPath: string, envelope: ProductControlEnvelopeV1, timeoutMs: number, maxResponseBytes: number): Promise<JsonV1> => new Promise((resolve, reject) => {
  const body = JSON.stringify(envelope);
  if (Buffer.byteLength(body) > contractShape.transport.maxRequestBytes) { reject(new ConnectProductControlError("invalid_envelope")); return; }
  let settled = false;
  const fail = (error: ConnectProductControlError): void => { if (settled) return; settled = true; outgoing.destroy(); reject(error); };
  const outgoing = request({ socketPath, path: contractShape.transport.path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (response) => {
    let received = "";
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => { received += chunk; if (Buffer.byteLength(received) > maxResponseBytes) fail(new ConnectProductControlError("response_too_large")); });
    response.on("end", () => {
      if (settled) return;
      let value: unknown;
      try { value = JSON.parse(received); } catch { fail(new ConnectProductControlError("invalid_response", response.statusCode)); return; }
      if (!isJson(value)) { fail(new ConnectProductControlError("invalid_response", response.statusCode)); return; }
      if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) { fail(new ConnectProductControlError("request_rejected", response.statusCode)); return; }
      settled = true;
      resolve(value);
    });
  });
  outgoing.setTimeout(timeoutMs, () => fail(new ConnectProductControlError("timeout")));
  outgoing.on("error", () => fail(new ConnectProductControlError("transport_error")));
  outgoing.end(body);
});

export const createConnectClient = (options: ConnectClientOptions): ConnectClient => {
  if (!isRecord(options) || typeof options.socketPath !== "string" || !options.socketPath.startsWith("/") || options.socketPath.includes("\0")) throw new ConnectProductControlError("invalid_options");
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxResponseBytes = options.maxResponseBytes ?? 1_048_576;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1_024 || maxResponseBytes > 8_388_608) throw new ConnectProductControlError("invalid_options");
  let preflight: Promise<ProductControlDiscoveryV1> | undefined;
  const discover = async (): Promise<ProductControlDiscoveryV1> => {
    const value = await exchange(options.socketPath, { schema: "connect.control.v1", operation: "discover" }, timeoutMs, maxResponseBytes);
    const result = decodeDiscovery(value);
    if (result === undefined) throw new ConnectProductControlError("invalid_response");
    if (!sameCompatibility(result)) throw new ConnectProductControlError("compatibility_mismatch");
    return result;
  };
  const ensureCompatible = (): Promise<ProductControlDiscoveryV1> => preflight ??= discover();
  const control: ProductControlClient = Object.freeze({
    discover: ensureCompatible,
    request: async (envelope: ProductControlEnvelopeV1): Promise<JsonV1> => {
      if (!validEnvelope(envelope)) throw new ConnectProductControlError("invalid_envelope");
      if (envelope.operation === "discover") return ensureCompatible() as unknown as JsonV1;
      await ensureCompatible();
      return exchange(options.socketPath, envelope, timeoutMs, maxResponseBytes);
    },
  });
  return Object.freeze({ control: () => control });
};
