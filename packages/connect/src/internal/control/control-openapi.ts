import { connectProductControlCompatibilityV1 } from "@enclavis/connect-sdk";
import type { WireValue } from "../agents/wire-value.js";
import { PRODUCT_CONTROL_DESCRIPTORS, PRODUCT_CONTROL_ENVELOPE_SCHEMA, parseProductControlInput, type ProductControlOperationV1 } from "./product-control.js";

type Schema = { readonly [key: string]: WireValue | Schema | readonly Schema[] };
const text = (maxLength = 256): Schema => ({ type: "string", minLength: 1, maxLength });
const digest: Schema = { type: "string", pattern: "^[0-9a-f]{64}$" };
const toolName: Schema = { type: "string", pattern: "^[a-z][a-z0-9_]{0,62}$" };
const authority: Schema = { enum: ["local", "enclavis"] };
const shape = (properties: { readonly [key: string]: Schema }, required: readonly string[] = Object.keys(properties)): Schema => ({ type: "object", additionalProperties: false, required, properties });
const invocation = shape({ authorityId: authority, invocationId: digest, continuationId: digest }, ["invocationId", "continuationId"]);
const confirmation = shape({ planId: { type: "string" }, planDigest: { type: "string", pattern: "^[a-f0-9]{64}$" }, decision: { enum: ["approve", "deny"] }, recoveryChoice: { enum: ["complete_original_generation", "rollback_original_generation"] } }, ["planId", "planDigest", "decision"]);
const a = "a".repeat(64);
const b = "b".repeat(64);

/*
 * Inputs spelled out field by field, keyed by action and operation. Each example
 * must pass the one input parser, so a field changed there fails the document.
 */
const SPELLED: { readonly [key: string]: { readonly schema: Schema; readonly example: { readonly [key: string]: WireValue } } } = {
  "product.pause commit": { schema: shape({ paused: { type: "boolean" } }), example: { paused: true } },
  "product.lifecycle commit": { schema: shape({ action: { enum: ["stop", "uninstall-preserve", "uninstall-remove"] } }), example: { action: "stop" } },
  "product.command_line commit": { schema: shape({ op: { enum: ["link", "shell", "remove"] } }), example: { op: "remove" } },
  "product.changes query": { schema: shape({ after: shape({ boot: text(), revision: { type: "integer", minimum: 0 } }) }, []), example: { after: { boot: "boot", revision: 0 } } },
  "connections.rename commit": { schema: shape({ connectionId: text(), label: { type: "string", maxLength: 256 }, description: { type: "string", maxLength: 600 } }), example: { connectionId: "connection", label: "Mail", description: "" } },
  "connections.recheck commit": { schema: shape({ connectionId: text() }), example: { connectionId: "connection" } },
  "connections.hold_sends commit": { schema: shape({ connectionId: text(), on: { type: "boolean" } }), example: { connectionId: "connection", on: true } },
  "models.set_enabled commit": { schema: shape({ connectionId: text(), enabled: { type: "boolean" }, operationKey: { type: "string", maxLength: 256 } }, ["connectionId", "enabled"]), example: { connectionId: "connection", enabled: true, operationKey: "key" } },
  "agents.start_in_terminal commit": { schema: shape({ agentId: text() }), example: { agentId: "codex" } },
  "workbench.open commit": { schema: shape({ agentKind: text(), folderHandle: text() }), example: { agentKind: "codex", folderHandle: "folder" } },
  "browser.setup commit": { schema: shape({ browser: { type: "string", maxLength: 64 } }), example: { browser: "chrome" } },
  "tokens.read query": { schema: shape({ agentId: { type: "string", maxLength: 64 } }), example: { agentId: "codex" } },
  "removals.undo commit": { schema: shape({ holdId: text() }), example: { holdId: "hold" } },
  "calls.undo commit": { schema: shape({ invocationId: digest }), example: { invocationId: a } },
  "invocations.inspect inspect": { schema: shape({ authorityId: authority, invocationId: digest, continuationId: digest }, []), example: { authorityId: "local", invocationId: a, continuationId: b } },
  "invocations.cancel cancel": { schema: invocation, example: { authorityId: "local", invocationId: a, continuationId: b } },
  "invocations.retry retry": { schema: invocation, example: { authorityId: "local", invocationId: a, continuationId: b } },
  "invocations.resume resume": { schema: shape({ authorityId: authority, invocationId: digest, continuationId: digest, decision: { enum: ["approve", "deny"] }, remember: { enum: [true, "session"], description: "Only with approve, and never for a call from Enclavis." }, via: { const: "notification" } }, ["invocationId", "continuationId", "decision"]), example: { authorityId: "local", invocationId: a, continuationId: b, decision: "approve", remember: "session", via: "notification" } },
  "built_tools.run commit": { schema: shape({ name: toolName, action: toolName, input: { type: "object" } }, ["name", "input"]), example: { name: "tool", action: "run", input: {} } },
  "built_tools.trial commit": { schema: shape({ name: toolName, version: { type: "integer", minimum: 1 }, action: toolName, input: { type: "object" } }, ["name", "version", "input"]), example: { name: "tool", version: 1, action: "run", input: {} } },
  "built_tools.decide commit": { schema: shape({ name: toolName, version: { type: "integer", minimum: 1 }, decision: { enum: ["make_live", "decline", "rollback", "retire"] } }), example: { name: "tool", version: 1, decision: "decline" } },
  "built_tools.skill commit": { schema: shape({ name: toolName, version: { type: "integer", minimum: 1 }, skill: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,62}$" }, text: { type: "string", maxLength: 1_048_576 } }, ["name", "version", "skill"]), example: { name: "tool", version: 1, skill: "notes", text: "" } },
  "agents.import commit": { schema: shape({ itemIds: { type: "array", minItems: 1, maxItems: 256, items: { type: "string", pattern: "^[a-f0-9]{32}$" } } }), example: { itemIds: ["a".repeat(32)] } },
  "built_tools.restore commit": { schema: shape({ name: toolName, version: { type: "integer", minimum: 1 } }), example: { name: "tool", version: 1 } },
  "built_tools.rename commit": { schema: shape({ name: toolName, to: { type: "string", maxLength: 64 } }), example: { name: "tool", to: "Tool" } },
  "built_tools.screen commit": { schema: shape({ name: toolName }), example: { name: "tool" } },
  "built_tools.data query": { schema: shape({ name: toolName, table: { type: "string", maxLength: 128 } }, ["name"]), example: { name: "tool", table: "rows" } },
  "built_tools.data_change commit": { schema: shape({ name: toolName, change: { enum: ["export", "clear"] } }), example: { name: "tool", change: "export" } },
};

/*
 * When the Connect window is the only caller allowed. The dispatcher's guards
 * in product-control.ts decide; this names them for the reader.
 */
const WINDOW: { readonly [key: string]: string } = {
  "invocations.resume resume": "Always. Only the person answers an approval, in the Connect window.",
  "built_tools.trial commit": "Always.",
  "built_tools.run commit": "Always.",
  "built_tools.restore commit": "Always.",
  "built_tools.data query": "Always.",
  "built_tools.screen commit": "Always.",
  "built_tools.skill commit": "Always.",
  "built_tools.data_change commit": "Always, except export.",
  "built_tools.decide commit": "For make_live and rollback.",
  "tokens.change commit": "For everything but revoke.",
  "product.command_line commit": "For link and shell.",
  "trust.change commit": "For a change that gives less protection.",
  "schedules.change commit": "For everything but pause, decline, remove and stop, unless the person lets schedules and events change outside the window.",
  "events.change commit": "For everything but pause and remove, unless the person lets schedules and events change outside the window.",
};

const inputFor = (actionId: string, operation: ProductControlOperationV1, contract: string): Schema => {
  /* A commit after a prepare answers the plan it returned. */
  const spelled = SPELLED[`${actionId} ${operation}`] ?? (operation === "commit" && contract.endsWith("|OwnerConfirmationV1") ? { schema: confirmation, example: { planId: "plan", planDigest: a, decision: "approve" } } : undefined);
  if (spelled !== undefined && parseProductControlInput(actionId, operation, spelled.example) === undefined) throw new Error(`spelled input no longer matches the parser: ${actionId} ${operation}`);
  if (spelled !== undefined) return { ...spelled.schema, title: contract, examples: [spelled.example] };
  if (parseProductControlInput(actionId, operation, {}) !== undefined) return { type: "object", title: contract, description: "An empty object is a complete input.", examples: [{}] };
  return { type: "object", title: contract, description: "Connect checks these fields. They are not spelled out here yet." };
};

const failure: Schema = { type: "object", required: ["error"], properties: { error: { type: "string" } } };
const answer = (description: string, schema: Schema = { type: "object" }): Schema => ({ description, content: { "application/json": { schema } } });

/** The OpenAPI 3.1 document for the control socket, built from the action descriptors alone. */
export const controlOpenApiDocument = (): Schema => {
  for (const key of [...Object.keys(SPELLED), ...Object.keys(WINDOW)]) if (!PRODUCT_CONTROL_DESCRIPTORS.some((item) => `${item.actionId} ${item.legalOperations.find((operation) => key.endsWith(` ${operation}`))}` === key)) throw new Error(`no such action: ${key}`);
  const published = PRODUCT_CONTROL_DESCRIPTORS.filter((item) => item.internal !== true && !item.actionId.startsWith("presentation."));
  const schemas: { [name: string]: Schema } = {};
  for (const item of published) for (const operation of item.legalOperations) {
    schemas[`${item.actionId}.${operation}`] = {
      type: "object",
      title: `${item.actionId} ${operation}`,
      additionalProperties: false,
      required: ["schema", "operation", "actionId", "input"],
      properties: { schema: { const: "connect.control.v1" }, operation: { const: operation }, actionId: { const: item.actionId }, input: inputFor(item.actionId, operation, item.inputContract) },
      "x-connect-effect": item.effect,
      "x-connect-owner": item.owner,
      ...WINDOW[`${item.actionId} ${operation}`] === undefined ? {} : { "x-connect-window-only": WINDOW[`${item.actionId} ${operation}`]! },
    };
  }
  schemas.discover = { type: "object", title: "discover", additionalProperties: false, required: ["schema", "operation"], properties: { schema: { const: "connect.control.v1" }, operation: { const: "discover" } } };
  schemas.describe = { type: "object", title: "describe", additionalProperties: false, required: ["schema", "operation", "actionId"], properties: { schema: { const: "connect.control.v1" }, operation: { const: "describe" }, actionId: { enum: published.map((item) => item.actionId) } } };
  return {
    openapi: "3.1.0",
    info: {
      title: "Enclavis Connect control API",
      version: connectProductControlCompatibilityV1.releaseId,
      description: [
        "Connect answers HTTP on its control socket on this Mac. It listens on no network port for this API.",
        "Call it with curl --unix-socket and the socket path, for example: curl --unix-socket \"$SOCKET\" http://connect/v1/control/openapi.json",
        "The socket is the file connectd.sock in the Connect data folder, or ENCLAVIS_CONNECT_SOCKET when that is set. The Control API row in Connect Settings shows it, and product.network query answers it as controlSocket.",
        "Only your own macOS user can open the socket, so there is no key. Another user is refused by the system before Connect reads anything.",
        "Some actions take the Connect window. They are marked x-connect-window-only and answer 403 connect_window_required from any other caller.",
        `Contract ${connectProductControlCompatibilityV1.contract}, digest ${connectProductControlCompatibilityV1.contractDigest}.`,
      ].join("\n\n"),
    },
    servers: [{ url: "http://connect", description: "The Connect control socket. The host name is not looked up." }],
    security: [],
    paths: {
      "/v1/health": { get: { operationId: "health", summary: "Whether connectd is running", responses: { 200: answer("Connect is running.") } } },
      "/v1/control/openapi.json": { get: { operationId: "openapi", summary: "This document", responses: { 200: answer("The OpenAPI 3.1 document.") } } },
      "/v1/control/action": {
        post: {
          operationId: "action",
          summary: "Run one action",
          description: "Send one envelope. discover lists the actions this Connect runs now. describe returns one action. Every other operation names an action and its input.",
          requestBody: { required: true, content: { "application/json": { schema: { oneOf: Object.keys(schemas).map((name) => ({ $ref: `#/components/schemas/${name}` })) } } } },
          responses: {
            200: answer("The owner's answer."),
            400: answer("invalid_control_envelope, invalid_control_input, unsupported_control_operation or unknown_action.", failure),
            403: answer("connect_window_required: answer this in the Connect app. local_user_required: a person must ask.", failure),
            404: answer("unknown_action or not_found.", failure),
            409: answer("The owner changed since you read it.", failure),
            503: answer("owner_unavailable: that part of Connect is not running.", failure),
          },
        },
      },
    },
    components: { schemas: { ControlEnvelope: PRODUCT_CONTROL_ENVELOPE_SCHEMA, ...schemas } },
  };
};
