import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Catalogue } from "../../catalogue/index.js";
import type { InvocationOutcomeV1, ResourceDescriptionV1 } from "../../contracts/types.js";
import { createApprovalResume } from "../../contracts/validation.js";

/** The client's answer to one form elicitation, as MCP 2025-06-18 defines it. */
export type ElicitationAnswer =
  | { readonly action: "accept"; readonly content: Readonly<Record<string, unknown>> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" };
export type Elicit = (message: string, requestedSchema: Readonly<Record<string, unknown>>) => Promise<ElicitationAnswer | undefined>;

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const answerOf = (value: unknown): ElicitationAnswer | undefined => {
  const result = record(value);
  if (result?.action === "decline" || result?.action === "cancel") return { action: result.action };
  if (result?.action !== "accept") return undefined;
  return { action: "accept", content: record(result.content) ?? {} };
};

const maximumWaitMs = 10 * 60_000;

/**
 * Carries server to client form elicitation over the streamable HTTP answer
 * to the tools/call that needs it. Only a client that declared elicitation in
 * its initialize request is asked; every other client keeps the owner path.
 */
export const createElicitationBroker = () => {
  // Each client that declared elicitation, with how to tell its pass is still live: one whose pass ended goes at the next initialize.
  const declared = new Map<string, () => boolean>();
  const pending = new Map<string, { readonly principal: string; readonly settle: (answer: ElicitationAnswer | undefined) => void }>();
  return {
    observe(principal: string, message: unknown, isCurrent: () => boolean): void {
      const envelope = record(message);
      if (envelope?.method !== "initialize") return;
      for (const [key, current] of declared) if (!current()) declared.delete(key);
      const elicitation = record(record(record(envelope.params)?.capabilities)?.elicitation);
      if (elicitation === undefined || (elicitation.form === undefined && elicitation.url !== undefined)) declared.delete(principal);
      else declared.set(principal, isCurrent);
    },
    /** A client's response to an elicitation arrives as its own POST. */
    settles(principal: string, message: unknown): boolean {
      const envelope = record(message);
      if (envelope === undefined || envelope.method !== undefined || typeof envelope.id !== "string" || (!("result" in envelope) && !("error" in envelope))) return false;
      const waiting = pending.get(envelope.id);
      if (waiting === undefined || waiting.principal !== principal) return true;
      pending.delete(envelope.id);
      waiting.settle("result" in envelope ? answerOf(envelope.result) : undefined);
      return true;
    },
    open(principal: string, request: IncomingMessage, response: ServerResponse, headers: Readonly<Record<string, string>>, protocolVersion: string, budgetMs: number | undefined) {
      let streaming = false;
      const acceptsStream = String(request.headers.accept ?? "").includes("text/event-stream");
      const elicit: Elicit | undefined = !declared.has(principal) || !acceptsStream ? undefined : async (message, requestedSchema) => {
        if (response.writableEnded || response.destroyed) return undefined;
        if (!streaming) {
          response.writeHead(200, { ...headers, "content-type": "text/event-stream", "cache-control": "no-cache", "mcp-protocol-version": protocolVersion });
          streaming = true;
        }
        const id = `elicitation-${randomUUID()}`;
        return await new Promise<ElicitationAnswer | undefined>((resolve) => {
          const finish = (answer: ElicitationAnswer | undefined): void => { clearTimeout(timer); response.off("close", closed); pending.delete(id); resolve(answer); };
          const closed = (): void => { finish(undefined); };
          const timer = setTimeout(() => { finish(undefined); }, Math.min(budgetMs ?? maximumWaitMs, maximumWaitMs));
          pending.set(id, { principal, settle: finish });
          response.on("close", closed);
          response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, method: "elicitation/create", params: { message, requestedSchema } })}\n\n`);
        });
      };
      return {
        elicit,
        /** Ends a streamed answer with its final message; false when the answer was never streamed. */
        finish(value: unknown): boolean {
          if (!streaming) return false;
          if (!response.writableEnded) response.end(value === undefined ? undefined : `event: message\ndata: ${JSON.stringify(value)}\n\n`);
          return true;
        },
      };
    },
  };
};

/**
 * Asks the client to decide an approval pause. Accept approves, decline
 * denies, and cancel or no answer leaves the pause for the owner in Connect.
 */
export const decideByElicitation = async (catalogue: Catalogue, elicit: Elicit | undefined, first: InvocationOutcomeV1): Promise<InvocationOutcomeV1> => {
  let outcome = first;
  for (let asked = 0; elicit !== undefined && asked < 16 && outcome.status === "continuation" && outcome.continuationKind === "approval"; asked += 1) {
    const answer = await elicit(`${outcome.prompt}\n\nAccept to allow this call. Decline to refuse it. Cancel leaves the decision to the owner in Enclavis Connect.`, { type: "object", properties: {} });
    if (answer === undefined || answer.action === "cancel") return outcome;
    const { invocationId, continuationId } = outcome;
    outcome = await catalogue.resume({ schema: "ResumeRequestV1", ...(outcome.authorityId === undefined ? {} : { authorityId: outcome.authorityId }), invocationId, continuationId, completion: createApprovalResume({ invocationId, continuationId, decision: answer.action === "accept" ? "approve" : "deny" }) });
  }
  return outcome;
};

const primitive = (schema: unknown): schema is Record<string, unknown> => {
  const field = record(schema);
  return field !== undefined && (["string", "number", "integer", "boolean"].includes(field.type as string) || Array.isArray(field.enum));
};

/**
 * Asks the client for required inputs the agent left out. Only flat string,
 * number, integer, boolean and enum fields can be asked for in a form.
 */
export const completeInputByElicitation = async (elicit: Elicit | undefined, description: ResourceDescriptionV1, input: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>> | undefined> => {
  if (elicit === undefined || description.status !== "available") return input;
  const properties = record(description.inputSchema.properties) ?? {};
  const required = Array.isArray(description.inputSchema.required) ? description.inputSchema.required.filter((name): name is string => typeof name === "string") : [];
  const missing = required.filter((name) => input[name] === undefined && primitive(properties[name]));
  if (missing.length === 0) return input;
  const fields = Object.fromEntries(missing.map((name) => {
    const field = properties[name] as Record<string, unknown>;
    const { type, enum: choices, description: about, title, minimum, maximum, minLength, maxLength, format } = field;
    return [name, Object.fromEntries(Object.entries({ type: type ?? "string", enum: choices, description: about, title, minimum, maximum, minLength, maxLength, format }).filter(([, value]) => value !== undefined))];
  }));
  const answer = await elicit(`${description.label} needs ${missing.length === 1 ? "one more input" : "more inputs"} before it can run.`, { type: "object", properties: fields, required: missing });
  if (answer?.action !== "accept") return answer === undefined ? input : undefined;
  return { ...input, ...Object.fromEntries(missing.filter((name) => answer.content[name] !== undefined).map((name) => [name, answer.content[name]])) };
};
