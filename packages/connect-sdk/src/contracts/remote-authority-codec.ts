import type { JsonV1 } from "./types.js";
import { catalogueServeKindsV1, remoteAuthorityProtocolVersionV1, type RemoteAuthorityClientEnvelopeV1, type RemoteAuthorityServerEnvelopeV1, type RemoteAuthorityStreamEventV1, type RemoteAuthorityStreamTerminalV1 } from "./remote-authority.js";

const requestKinds = new Set(["webhook.route", "webhook.result", "handshake", "registration.declare", "registration.undeclare", "connections.snapshot", "connections.command", "catalogue.search", "catalogue.describe", "invocation.start", "invocation.inspect", "invocation.resume", "invocation.cancel", "invocation.retry", "invocation.reconcile", "invocation.input", "stream.replay", "artifact.open", "artifact.cancel", "ping", "agents.report", "wake.claim", "wake.output", "wake.settle", "projects.list", "wake.outcome", "levels.ack", "wake.stage", "wake.decided", "wake.room", "response"]);
const serverKinds = new Set(["response", "stream.event", "stream.terminal", "pong", "auth.required", "overload", "protocol.error", "wake.offer", "wake.cancel", "levels.lower", "wake.decide", "webhook.deliver", ...catalogueServeKindsV1]);
const record = (value: unknown): value is Record<string, unknown> => value !== null && Object.prototype.toString.call(value) === "[object Object]";
const exact = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const text = (value: unknown, maximum = 256): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum;
const generation = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const json = (value: unknown, depth = 0): value is JsonV1 => depth <= 32 && (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || Array.isArray(value) && value.every((entry) => json(entry, depth + 1)) || record(value) && Object.values(value).every((entry) => json(entry, depth + 1)));

export const encodeRemoteAuthorityClientEnvelopeV1 = (value: RemoteAuthorityClientEnvelopeV1): string => JSON.stringify(value);

export const decodeRemoteAuthorityClientEnvelopeV1 = (raw: string): RemoteAuthorityClientEnvelopeV1 | undefined => {
  let value: unknown; try { value = JSON.parse(raw); } catch { return undefined; }
  if (!record(value) || !exact(value, ["schema", "protocolVersion", "socketGeneration", "requestId", "kind", "payload"]) || value.schema !== "RemoteAuthorityClientEnvelopeV1" || value.protocolVersion !== remoteAuthorityProtocolVersionV1 || !generation(value.socketGeneration) || !text(value.requestId) || !requestKinds.has(String(value.kind)) || !json(value.payload)) return undefined;
  return value as unknown as RemoteAuthorityClientEnvelopeV1;
};

export const decodeRemoteAuthorityServerEnvelopeV1 = (raw: string): RemoteAuthorityServerEnvelopeV1 | undefined => {
  let value: unknown; try { value = JSON.parse(raw); } catch { return undefined; }
  if (!record(value) || !exact(value, ["schema", "protocolVersion", "socketGeneration", "requestId", "kind", "payload"]) || value.schema !== "RemoteAuthorityServerEnvelopeV1" || value.protocolVersion !== remoteAuthorityProtocolVersionV1 || !generation(value.socketGeneration) || (value.requestId !== undefined && !text(value.requestId)) || !serverKinds.has(String(value.kind)) || !json(value.payload)) return undefined;
  return value as unknown as RemoteAuthorityServerEnvelopeV1;
};

export const decodeRemoteAuthorityStreamEventV1 = (value: JsonV1, terminal = false): RemoteAuthorityStreamEventV1 | RemoteAuthorityStreamTerminalV1 | undefined => {
  if (!record(value) || !exact(value, ["schema", "streamId", "sequence", "digest", "payload", "terminal"]) || value.schema !== (terminal ? "RemoteAuthorityStreamTerminalV1" : "RemoteAuthorityStreamEventV1") || !text(value.streamId) || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0 || typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest) || !json(value.payload) || (terminal && value.terminal !== true)) return undefined;
  return value as unknown as RemoteAuthorityStreamEventV1 | RemoteAuthorityStreamTerminalV1;
};

