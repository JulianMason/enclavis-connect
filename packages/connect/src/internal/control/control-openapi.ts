import { connectProductControlCompatibilityV1 } from "@enclavis/connect-sdk";
import type { WireValue } from "../agents/wire-value.js";
import { PRODUCT_CONTROL_DESCRIPTORS, PRODUCT_CONTROL_ENVELOPE_SCHEMA, parseProductControlInput, type ProductControlOperationV1 } from "./product-control.js";
import { CONTROL_INPUT_SCHEMAS } from "./control-input-schemas.js";
import { CONTROL_API_DEFAULT_PORT } from "./control-api-port.js";
import { TEAM_CHANGES, TEAM_READS } from "../reach/team.js";

export type Schema = { readonly [key: string]: WireValue | Schema | readonly Schema[] };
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
  "product.harness_updates commit": { schema: shape({ on: { type: "boolean", description: "Whether Connect updates each harness by itself, to any release from the oldest version it has proved." } }), example: { on: false } },
  "product.lifecycle commit": { schema: shape({ action: { enum: ["stop", "uninstall-preserve", "uninstall-remove"] } }), example: { action: "stop" } },
  "product.command_line commit": { schema: shape({ op: { enum: ["link", "shell", "remove"] } }), example: { op: "remove" } },
  "product.changes query": { schema: shape({ after: shape({ boot: text(), revision: { type: "integer", minimum: 0 } }) }, []), example: { after: { boot: "boot", revision: 0 } } },
  "agents.progress query": { schema: shape({ planId: text(), after: { type: "integer", minimum: 0, description: "Steps already seen; the answer waits until there are more or the repair ends." } }, ["planId"]), example: { planId: "plan", after: 0 } },
  "connections.rename commit": { schema: shape({ connectionId: text(), label: { type: "string", maxLength: 256 }, description: { type: "string", maxLength: 600 } }), example: { connectionId: "connection", label: "Mail", description: "" } },
  "connections.recheck commit": { schema: shape({ connectionId: text() }), example: { connectionId: "connection" } },
  "connections.debug_log query": { schema: shape({ connectionId: text() }), example: { connectionId: "connection" } },
  "connections.debug_log commit": { schema: shape({ connectionId: text(), minutes: { type: "integer", minimum: 0, maximum: 1440, description: "How long to keep the raw request log on; 0 turns it off." } }), example: { connectionId: "connection", minutes: 30 } },
  "connections.hold_sends commit": { schema: shape({ connectionId: text(), on: { type: "boolean" } }), example: { connectionId: "connection", on: true } },
  "models.set_enabled commit": { schema: shape({ connectionId: text(), enabled: { type: "boolean" }, operationKey: { type: "string", maxLength: 256 } }, ["connectionId", "enabled"]), example: { connectionId: "connection", enabled: true, operationKey: "key" } },
  "agents.start_in_terminal commit": { schema: shape({ agentId: text() }), example: { agentId: "codex" } },
  "agents.claude_sign_in commit": { schema: shape({ code: { type: "string", minLength: 1, maxLength: 4096, description: "The code claude.ai shows when its page cannot send the person back by itself." } }, []), example: {} },
  "workbench.open commit": { schema: shape({ agentKind: text(), folderHandle: text() }), example: { agentKind: "codex", folderHandle: "folder" } },
  "browser.setup commit": { schema: shape({ browser: { type: "string", maxLength: 64 } }), example: { browser: "Google Chrome" } },
  "browser.remove commit": { schema: shape({ connectionId: { type: ["string", "null"], minLength: 1, maxLength: 256, description: "Remove only the displayed connection. Null retries cleanup without a live source." } }, []), example: { connectionId: "connection" } },
  "tokens.read query": { schema: shape({ agentId: { type: "string", maxLength: 64 } }), example: { agentId: "codex" } },
  "removals.undo commit": { schema: shape({ holdId: text() }), example: { holdId: "hold" } },
  "calls.undo commit": { schema: shape({ invocationId: digest }), example: { invocationId: a } },
  "invocations.inspect inspect": { schema: shape({ authorityId: authority, invocationId: digest, continuationId: digest }, []), example: { authorityId: "local", invocationId: a, continuationId: b } },
  "invocations.cancel cancel": { schema: invocation, example: { authorityId: "local", invocationId: a, continuationId: b } },
  "invocations.retry retry": { schema: invocation, example: { authorityId: "local", invocationId: a, continuationId: b } },
  "invocations.resume resume": { schema: shape({ authorityId: authority, invocationId: digest, continuationId: digest, decision: { enum: ["approve", "deny"] }, remember: { enum: [true, "session"], description: "Only with approve, and never for a call from Enclavis." }, via: { const: "notification" } }, ["invocationId", "continuationId", "decision"]), example: { authorityId: "local", invocationId: a, continuationId: b, decision: "approve", remember: "session", via: "notification" } },
  "built_tools.run commit": { schema: shape({ name: toolName, action: toolName, input: { type: "object" } }, ["name", "input"]), example: { name: "tool", action: "run", input: {} } },
  "built_tools.trial commit": { schema: shape({ name: toolName, version: { type: "integer", minimum: 1 }, action: toolName, input: { type: "object" } }, ["name", "version", "input"]), example: { name: "tool", version: 1, action: "run", input: {} } },
  "built_tools.decide commit": { schema: shape({ name: toolName, version: { type: "integer", minimum: 1 }, decision: { enum: ["make_live", "decline", "rollback", "retire"] }, packages: { type: "array", maxItems: 500, items: { type: "string", maxLength: 300 }, description: "Each new npm package the person approves, as name@version. Make live waits until every new one is named." } }, ["name", "version", "decision"]), example: { name: "tool", version: 1, decision: "decline" } },
  "built_tools.skill commit": { schema: shape({ name: toolName, version: { type: "integer", minimum: 1 }, skill: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,62}$" }, text: { type: "string", maxLength: 1_048_576 } }, ["name", "version", "skill"]), example: { name: "tool", version: 1, skill: "notes", text: "" } },
  "agents.import commit": { schema: shape({ itemIds: { type: "array", minItems: 1, maxItems: 256, items: { type: "string", pattern: "^[a-f0-9]{32}$" } } }), example: { itemIds: ["a".repeat(32)] } },
  "built_tools.restore commit": { schema: shape({ name: toolName, version: { type: "integer", minimum: 1 } }), example: { name: "tool", version: 1 } },
  "built_tools.rename commit": { schema: shape({ name: toolName, to: { type: "string", maxLength: 64 } }), example: { name: "tool", to: "Tool" } },
  "built_tools.screen commit": { schema: shape({ name: toolName }), example: { name: "tool" } },
  "built_tools.data query": { schema: shape({ name: toolName, table: { type: "string", maxLength: 128 } }, ["name"]), example: { name: "tool", table: "rows" } },
  "built_tools.data_change commit": { schema: shape({ name: toolName, change: { enum: ["export", "clear"] } }), example: { name: "tool", change: "export" } },
  "workspaces.rename commit": { schema: shape({ workspaceId: text(), name: { type: "string", maxLength: 512 } }), example: { workspaceId: "workspace", name: "Work" } },
  "workspaces.remove commit": { schema: shape({ workspaceId: text() }), example: { workspaceId: "workspace" } },
  "devices.pair_computer commit": { schema: shape({ publicKey: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$", description: "The cloud computer's own X25519 public key, 32 bytes in base64url with no padding, from enclavis-connect remote key." }, name: { type: "string", minLength: 1, maxLength: 64, description: "What the cloud computer is called here, 1 to 64 characters once trimmed." } }), example: { publicKey: "A".repeat(43), name: "Cloud computer" } },
  "devices.rename commit": { schema: shape({ deviceId: text(64), name: text(80) }), example: { deviceId: "device", name: "Work laptop" } },
  "devices.remove commit": { schema: shape({ deviceId: text(64) }), example: { deviceId: "device" } },
  "devices.reach commit": { schema: shape({ deviceId: text(64), reach: { enum: ["reads", "full"] } }), example: { deviceId: "device", reach: "reads" } },
  "devices.rotate commit": { schema: shape({ deviceId: text(64) }), example: { deviceId: "device" } },
  "devices.team commit": { schema: { anyOf: [shape({ op: { enum: ["trust", "untrust"], description: "Trust pins the team a linked browser offered; Untrust forgets the team and closes every link its member keys made." } }), shape({ op: { const: "allow" }, keyId: { ...text(64), description: "A member key the team lists but no other key of that member vouched for." } })] }, example: { op: "untrust" } },
  "devices.phone commit": { schema: { anyOf: [shape({ op: { enum: ["on", "off", "cancel", "awake-on", "awake-off"] } }), shape({ op: { const: "pair" }, name: { ...text(80), description: "What the phone is called here. When left out, the name the phone offers, else Phone." }, enclavis: { const: true, description: "Link Enclavis: the phone this pairs is the Enclavis web link, whose changes run with no ask in the window." } }, ["op"]), shape({ op: { const: "confirm" }, code: { type: "string", pattern: "^[0-9]{6}$", description: "The six digits the phone shows." } })] }, example: { op: "on" } },
  "devices.handover_take commit": { schema: shape({ handover: { type: "object", description: "The parts and harnesses of the HandoverV1 the owner's Mac answered. remote run sends it on the cloud computer." } }), example: { handover: {} } },
  "devices.handover_wipe commit": { schema: shape({}), example: {} },
  "sets.rotate_owner commit": { schema: shape({}), example: {} },
  "devices.relay commit": { schema: shape({ url: { anyOf: [{ type: "string", pattern: "^wss://", maxLength: 2048 }, { type: "null" }] } }), example: { url: "wss://relay.example:8443" } },
  "input_rules.change commit": { schema: { anyOf: [shape({ op: { const: "add" }, connectionId: text(128), operationKey: text(512), field: { type: "string", minLength: 1, maxLength: 300, description: "Dot separated path to the input field." }, kind: { enum: ["allow_match", "ask_above", "block_value"] }, value: { type: "string", minLength: 1, maxLength: 300, description: "The pattern, the number or the value." } }), shape({ op: { const: "remove" }, ruleId: text(64) })] }, example: { op: "add", connectionId: "connection", operationKey: "tool", field: "amount", kind: "ask_above", value: "100" } },
  "questions.answer commit": { schema: shape({ id: { type: "string", pattern: "^[0-9a-f]{32}$", description: "The id of one waiting question from the status list." }, answers: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1, maxLength: 4000 }, description: "One answer for each question, in order. Leave it out to decline." } }, ["id"]), example: { id: "0123456789abcdef0123456789abcdef", answers: ["Team"] } },
  "feedback.change commit": { schema: shape({ feedbackId: { type: "integer", minimum: 1, description: "One note. Leave it out to remove every note." } }, []), example: { feedbackId: 1 } },
  "agent_approvals.change commit": { schema: shape({ toolkitId: text(128), on: { type: "boolean" } }), example: { toolkitId: "toolkit", on: true } },
  "browser_access.read query": { schema: shape({ askId: { type: "string", minLength: 1, maxLength: 64, description: "From a program: where its set up or delegation ask stands. A settled answer is read once, with a delegation's credential." } }, []), example: {} },
  "browser_access.change commit": { schema: { anyOf: [shape({ op: { const: "ask", description: "From a browser tab: ask the window to allow the setup change it was just refused. From a program: ask the window to approve the whole set up plan Connect finds, or one model delegation." }, useEnvKeys: { type: "boolean", description: "From a program: also use keys found in the environment." }, delegation: shape({ label: text(80), lifetimeMs: { anyOf: [{ type: "integer", minimum: 60000 }, { type: "null" }], description: "How long it lasts. An hour when left out; null lasts until you revoke it." }, models: { type: "array", minItems: 1, maxItems: 64, items: text(256), description: "The models it may use. Any when left out." } }, ["label"]) }, ["op"]), shape({ op: { enum: ["approve", "decline"] }, askId: text(64) })] }, example: { op: "ask" } },
  "logins.change commit": { schema: { anyOf: [shape({ op: { enum: ["create", "unlock", "lock"], description: "Create makes the vault and answers its recovery kit once. Unlock opens it, which also opens its sync link; Lock closes both." } }), shape({ op: { const: "import" }, path: { type: "string", minLength: 1, maxLength: 4096, description: "The full path of a CSV, Bitwarden JSON or 1Password 1PUX file the person exported." } }), shape({ op: { enum: ["always", "ask"] }, id: { type: "string", pattern: "^[0-9a-f]{32}$", description: "The id of one login from the status list. Always runs it without asking while its title and site stay the same; Ask asks each time again." } }), shape({ op: { const: "allow_all" }, on: { type: "boolean", description: "Every login runs without asking while this is on." } }), shape({ op: { enum: ["find", "export_cancel"], description: "Find lists each browser profile that keeps logins, with how many, and opens no secret. Export cancel stops waiting for an export file." } }), shape({ op: { const: "import_sources" }, ids: { type: "array", minItems: 1, maxItems: 64, items: { type: "string", minLength: 1, maxLength: 4096 }, description: "The ids of browser profiles from Find. Connect reads each in memory, imports it and keeps it in sync." }, primaryPassword: { type: "string", minLength: 1, maxLength: 1024, description: "The Firefox primary password, used for this import alone and never kept." } }, ["op", "ids"]), shape({ op: { const: "sync" }, id: { type: "string", minLength: 1, maxLength: 4096, description: "The id of an imported browser profile." }, on: { type: "boolean", description: "Connect applies each change the browser makes while this is on." } }), shape({ op: { const: "export" }, app: { enum: ["passwords", "chrome"], description: "Opens the app at its export step, then imports and deletes the file the person saves." } })] }, example: { op: "lock" } },
  "reports.read query": { schema: shape({ reportId: { type: "string", pattern: "^([0-9a-f]{8}|[0-9a-f]{64})$", description: "One report by id or fingerprint. Leave it out to list them all." } }, []), example: {} },
  "reports.change commit": { schema: { anyOf: [shape({ op: { const: "make" }, text: { type: "string", minLength: 1, maxLength: 2000 } }), shape({ op: { const: "from_feedback" }, feedbackId: { type: "integer", minimum: 1 } }), shape({ op: { enum: ["send", "drop"] }, reportId: { type: "string", pattern: "^([0-9a-f]{8}|[0-9a-f]{64})$" } }), shape({ op: { const: "mode" }, mode: { enum: ["ask", "auto", "off"] } }), shape({ op: { const: "settings" }, repository: { anyOf: [{ type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$" }, { type: "null" }] }, connectionId: { anyOf: [{ type: "string", minLength: 1, maxLength: 128 }, { type: "null" }] }, intakeUrl: { anyOf: [{ type: "string", pattern: "^https://", maxLength: 2048 }, { type: "null" }] } }, ["op"])] }, example: { op: "mode", mode: "ask" } },
  "team.read query": { schema: shape({ action: { enum: [...TEAM_READS] }, input: { type: "object", description: "What the action needs, if anything." } }, ["action"]), example: { action: "members" } },
  "team.change commit": { schema: shape({ action: { enum: [...TEAM_CHANGES] }, input: { type: "object", description: "What the action needs, such as the role of a new member." } }, ["action"]), example: { action: "invite", input: { role: "member", name: "Adaeze" } } },
  "team.sso.read query": { schema: shape({}), example: {} },
  "team.sso.change commit": { schema: { anyOf: [shape({ op: { const: "set" }, issuer: { type: "string", pattern: "^https://", maxLength: 2048 }, clientId: text(512), secret: { type: "string", minLength: 1, maxLength: 4096, description: "Kept in the keychain, never shown again. Leave it out to keep the one kept." }, allowedDomains: { type: "array", minItems: 1, maxItems: 100, items: text(253) }, defaultRole: { enum: ["member", "admin"] }, openJoin: { type: "boolean", description: "Whether a verified email on an allowed domain joins with no invitation." } }, ["op", "issuer", "clientId", "allowedDomains"]), shape({ op: { const: "off" } }), shape({ op: { enum: ["invite", "uninvite"] }, email: text(320), role: { enum: ["member", "admin"] } }, ["op", "email"])] }, example: { op: "invite", email: "adaeze@example.com", role: "member" } },
  "sets.export commit": { schema: shape({ name: text(120) }), example: { name: "Team tools" } },
  "sets.preview query": { schema: shape({ bundle: { type: "object", description: "A signed ConnectSharedSetV1 bundle." } }), example: { bundle: { schema: "ConnectSharedSetV1" } } },
  "sets.import commit": { schema: shape({ bundle: { type: "object" }, planDigest: digest, keys: { type: "object", description: "Your own key for each connection that needs one, by its ref.", additionalProperties: { type: "string" } } }, ["bundle", "planDigest"]), example: { bundle: { schema: "ConnectSharedSetV1" }, planDigest: a } },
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
  "tokens.change commit": "For everything but revoke. A rotated token is shown only there. Over the Enclavis web link, delegate and revoke for the agent delegation run with no ask, and a delegation lasts at most an hour.",
  "product.command_line commit": "For link and shell.",
  "product.api commit": "For on and replace, which answer the new key once. Off works from any caller on this Mac.",
  "product.lan commit": "For on and pair, which let a new device in. Off and removing a device work from any caller on this machine.",
  "product.harness_updates commit": "For on. Off works from any caller on this machine.",
  "devices.reach commit": "To let a device reach more than read tools.",
  "devices.pair commit": "Always, or --confirm on a headless Connect.",
  "devices.rotate commit": "Always, or --confirm on a headless Connect.",
  "devices.pair_computer commit": "Always. A paired phone may ask for it: a new key becomes the owner's ask, and remote_change.read answers the ComputerPairingV1 once approved. The key of the cloud computer paired now answers at once, and so does a new key over the Enclavis web link.",
  "devices.handover_take commit": "Always, or --confirm on a headless Connect. remote run on the cloud computer sends it.",
  "devices.handover_wipe commit": "Always, or --confirm on a headless Connect. remote run sends it when the owner's Mac removed this computer.",
  "devices.team commit": "For trust and allow, or --confirm on a headless Connect. Untrust works from any caller on this Mac.",
  "devices.phone commit": "For on, pair and confirm, or --confirm on a headless Connect. Off and cancel work from any caller on this Mac.",
  "team.sso.change commit": "Always.",
  "trust.change commit": "For a change that gives less protection.",
  "memory.change commit": "For a higher spend limit, enabling session reading, importing, linking or unlinking sessions, and starting or resuming backfill. Shared session access requires local owner control.",
  "input_rules.change commit": "For an allow rule, and for removing an ask or block rule.",
  "agent_approvals.change commit": "To turn it on.",
  "browser_access.change commit": "For approve and decline.",
  "browser.setup commit": "The Connect window or its approval for this request. On headless Connect, use a fresh signed link or --confirm.",
  "browser.open_store commit": "The Connect window or its approval for this request. On headless Connect, use a fresh signed link or --confirm.",
  "logins.change commit": "For create, import, import_sources, export, unlock, always and turning allow_all or sync on.",
  "reports.change commit": "For send, settings and auto mode, or --confirm on a headless Connect.",
  "schedules.change commit": "For everything but pause, decline, remove and stop, unless the person lets schedules and events change outside the window.",
  "events.change commit": "For everything but pause and remove, unless the person lets schedules and events change outside the window.",
};

/* A typed input lives once under its contract name, so actions that share a type share one schema. */
const typedInput = (typed: Schema, contract: string, shared: { [name: string]: Schema }): Schema => {
  const name = contract.split("|")[0]!;
  const about = "The fields come from the type Connect parses this input into. Connect also checks lengths and formats.";
  if (shared[name] === undefined) shared[name] = { ...typed, title: name };
  return JSON.stringify(shared[name]) === JSON.stringify({ ...typed, title: name }) ? { $ref: `#/components/schemas/${name}`, description: about } : { ...typed, title: contract, description: about };
};

const inputFor = (actionId: string, operation: ProductControlOperationV1, contract: string, shared: { [name: string]: Schema }): Schema => {
  /* A commit after a prepare answers the plan it returned. */
  const spelled = SPELLED[`${actionId} ${operation}`] ?? (operation === "commit" && contract.endsWith("|OwnerConfirmationV1") ? { schema: confirmation, example: { planId: "plan", planDigest: a, decision: "approve" } } : undefined);
  if (spelled !== undefined && parseProductControlInput(actionId, operation, spelled.example) === undefined) throw new Error(`spelled input no longer matches the parser: ${actionId} ${operation}`);
  if (spelled !== undefined) return { ...spelled.schema, title: contract, examples: [spelled.example] };
  const typed = CONTROL_INPUT_SCHEMAS[`${actionId} ${operation}`];
  if (typed !== undefined) return typedInput(typed, contract, shared);
  if (parseProductControlInput(actionId, operation, {}) !== undefined) return { type: "object", title: contract, description: "An empty object is a complete input.", examples: [{}] };
  throw new Error(`input not described: ${actionId} ${operation}`);
};

const failure: Schema = { type: "object", required: ["error"], properties: { error: { type: "string" } } };
const answer = (description: string, schema: Schema = { type: "object" }): Schema => ({ description, content: { "application/json": { schema } } });

/** The OpenAPI 3.1 document for the control socket, built from the action descriptors alone. */
export const controlOpenApiDocument = (): Schema => {
  for (const key of [...Object.keys(SPELLED), ...Object.keys(WINDOW), ...Object.keys(CONTROL_INPUT_SCHEMAS)]) if (!PRODUCT_CONTROL_DESCRIPTORS.some((item) => `${item.actionId} ${item.legalOperations.find((operation) => key.endsWith(` ${operation}`))}` === key)) throw new Error(`no such action: ${key}`);
  const published = PRODUCT_CONTROL_DESCRIPTORS.filter((item) => item.internal !== true && !item.actionId.startsWith("presentation."));
  const schemas: { [name: string]: Schema } = {};
  const shared: { [name: string]: Schema } = {};
  for (const item of published) for (const operation of item.legalOperations) {
    schemas[`${item.actionId}.${operation}`] = {
      type: "object",
      title: `${item.actionId} ${operation}`,
      additionalProperties: false,
      required: ["schema", "operation", "actionId", "input"],
      properties: { schema: { const: "connect.control.v1" }, operation: { const: operation }, actionId: { const: item.actionId }, input: inputFor(item.actionId, operation, item.inputContract, shared) },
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
        "Connect answers HTTP on its control socket on this computer. Call it with curl --unix-socket and the socket path, for example: curl --unix-socket \"$SOCKET\" http://connect/v1/control/openapi.json",
        "The socket is the file connectd.sock in the Connect data folder, or ENCLAVIS_CONNECT_SOCKET when that is set. On Linux with the default data folder it is enclavis-connect.sock in $XDG_RUNTIME_DIR. The Control API row in Connect Settings shows it, and product.network query answers it as controlSocket. Only your own user can open the socket, so it takes no key.",
        "The same routes can also be served on a port on 127.0.0.1, for scripts that cannot open a socket. It is off until you turn it on in the Control API row. Connect then shows a key once; send it as Authorization: Bearer. Without the right key the port answers 401. A request with an Origin header, as a web page sends, answers 403. The port listens on this Mac only and sends no CORS headers. product.api query answers whether it is on and its port.",
        "Some actions take the Connect window. They are marked x-connect-window-only and answer 403 connect_window_required from any other caller, and always on the API port. A headless Connect also takes its owner's explicit confirm on the owner's socket.",
        `Contract ${connectProductControlCompatibilityV1.contract}, digest ${connectProductControlCompatibilityV1.contractDigest}.`,
      ].join("\n\n"),
    },
    servers: [
      { url: "http://connect", description: "The Connect control socket. The host name is not looked up. No key." },
      { url: "http://127.0.0.1:{port}", description: "The API port, when it is on. Send the key as a bearer.", variables: { port: { default: String(CONTROL_API_DEFAULT_PORT), description: "The port the Control API row in Settings shows." } } },
    ],
    security: [{}, { apiKey: [] }],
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
            401: answer("api_key_required: on the API port, the bearer is missing or wrong.", failure),
            403: answer("connect_window_required: answer this in the Connect app. local_user_required: a person must ask. origin_refused or host_refused: on the API port, a web page asked.", failure),
            404: answer("unknown_action or not_found.", failure),
            409: answer("The owner changed since you read it.", failure),
            503: answer("owner_unavailable: that part of Connect is not running.", failure),
          },
        },
      },
    },
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "The key Connect showed once when you turned the API port on. The socket needs none." } },
      schemas: { ControlEnvelope: PRODUCT_CONTROL_ENVELOPE_SCHEMA, ...shared, ...schemas },
    },
  };
};
