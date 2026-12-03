import type { ServerResponse } from "node:http";
import { ModelDispatchabilityError, type ModelOutputObserverV1, type ModelUsageV1 } from "../../catalogue/model-delivery.js";
import { OutboundTransportError } from "../upstream/http-request.js";
import { createIncrementalModelEventParser, type IncrementalModelEventV1 } from "./model-contract.js";
import { EndpointRefusal, failure, send, waitForRoom, type AuthenticatedPrincipal, type Relay, type RelayAnswer, type UpstreamCallV1 } from "./model-endpoint-primitives.js";
import { bodyRefuses, mergeUsage, providerRequestId, retryAfterMs, usageFromBody, usageFromEventValue } from "./model-usage.js";
import { classifyStreamEvent, streamFailureOf, type StreamEventClass, type StreamFailureClass, type StreamSettlementClass } from "./model-stream-settlement.js";
import type { ModelStreamRewriter } from "./opencode-responses-compat.js";
import { isWireArray, isWireObject, isWireText, type WireObject } from "./wire-value.js";

/** Sends one settled call upstream under its pass, optionally relaying its stream as it arrives. */
export type ModelForward = (call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, relay?: Relay, wholeTerminal?: (body: string) => boolean, assertDispatchable?: () => void) => Promise<{ status: number; headers: Readonly<Record<string, string>>; body: string }>;

/**
 * A streamed Chat Completions call carries the provider's own usage figures
 * only when it asks for them. Connect asks on every one it sends, so each call
 * is counted from what the provider reports. `added` says the harness did not
 * ask, so the relay keeps those figures from it.
 */
export const askStreamUsage = (request: WireObject): { readonly request: WireObject; readonly added: boolean } => {
  if (request.stream !== true) return { request, added: false };
  const options = isWireObject(request.stream_options) ? request.stream_options : {};
  if (options.include_usage === true) return { request, added: false };
  return { request: { ...request, stream_options: { ...options, include_usage: true } }, added: true };
};

/**
 * Some OpenAI compatible services answer 400 or 422 for a field they do not
 * know. Such an answer names the field, and only such an answer lets Connect
 * send the call again without it.
 */
export const refusesStreamUsage = (status: number | undefined, body: string | Buffer | undefined): boolean =>
  (status === 400 || status === 422) && body !== undefined && /stream_options|include_usage/i.test(body.toString("utf8"));

/** The event as the harness would have had it without the usage Connect asked for: the usage only chunk goes, and other chunks lose the field. */
const withoutUsage = (event: IncrementalModelEventV1): IncrementalModelEventV1 | undefined => {
  if (event.kind !== "data" || !Object.hasOwn(event.payload, "usage")) return event;
  if (isWireArray(event.payload.choices) && event.payload.choices.length === 0) return undefined;
  const { usage: _usage, ...payload } = event.payload;
  return { ...event, payload, raw: Buffer.from(`${event.event === undefined ? "" : `event: ${event.event}\n`}data: ${JSON.stringify(payload)}\n\n`, "utf8") };
};

/** Relays a stream progressively while Catalogue captures its durable result. */
export const relayModelAnswer = async (forward: ModelForward, response: ServerResponse, call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, rewrite?: ModelStreamRewriter, buffer = false, output?: ModelOutputObserverV1, assertDispatchable?: () => void, hideUsage = false): Promise<RelayAnswer> => {
  // The status the upstream gave, and nothing else, is what this reports. A
  // model that refuses in a tidy stream of events is still a model that
  // refused, and calling that an answer would let Connect tell an owner
  // their agent is working when it is not.
  let given: number | undefined;
  let rejected = false;
  let started = false;
  let contentType: string | undefined;
  let committed = false;
  let malformed = false;
  let doneMarker = false;
  let responseCompleted = false;
  let validForwardedEventCount = 0;
  let lastEventClass: StreamEventClass = "none";
  let lastEventContractValid = false;
  let responseDoneObserved = false;
  let explicitFailure: StreamFailureClass | undefined;
  let failurePayload: WireObject | undefined;
  // A Responses stream relayed as Responses ends on its own terms; a translated one ends when its rewriter says.
  const passesResponses = (call.path === "/responses" || call.path === "/responses/compact") && (rewrite === undefined || call.requestPath === "/v1/responses" || call.requestPath === "/v1/responses/compact");
  let completedValid = false;
  let completedForwarded = false;
  let savedProviderRequestId: string | undefined;
  let usage: ModelUsageV1 | undefined;
  const chunks: Buffer[] = [];
  const bodyChunks: Buffer[] = [];
  const framed: Buffer[] = [];
  const converted: Buffer[] = [];
  let eventStream = false;
    const incoming = createIncrementalModelEventParser((event) => {
    if (event.kind === "comment") return;
    if (event.kind === "malformed") { malformed = true; return; }
    if (event.kind === "data" || event.kind === "terminal") {
      const named = event.event ?? (isWireText(event.payload?.type) ? event.payload.type : undefined);
      if (named === "response.done") responseDoneObserved = true;
      ({ eventClass: lastEventClass, contractValid: lastEventContractValid } = classifyStreamEvent(named, event.payload));
      const failed = streamFailureOf(named, event.payload);
      // A translated stream states an incomplete answer in its own dialect, as a length finish.
      if (failed !== undefined && !(failed === "response_incomplete" && !passesResponses)) { explicitFailure = failed; failurePayload = event.payload; malformed = true; }
    }
    if ((event.kind === "data" || event.kind === "terminal") && event.payload !== undefined) usage = mergeUsage(usage, usageFromEventValue(event.payload));
    if (event.kind === "terminal" && event.event === "response.completed") { responseCompleted = true; completedValid = lastEventContractValid; }
    if (event.kind === "terminal" && event.event === undefined) doneMarker = true;
    if (!malformed) {
      validForwardedEventCount += 1;
      const shown = hideUsage ? withoutUsage(event) : event;
      if (shown === undefined) return;
      if (rewrite !== undefined) converted.push(rewrite.pushEvent(shown));
      else framed.push(shown.raw);
    }
  });
  const write = (bytes: Buffer): boolean => {
    if (bytes.byteLength === 0) return true;
    if (buffer) { chunks.push(bytes); return true; }
    const commit = (): void => {
      if (!committed) {
        response.writeHead(given ?? 200, { "content-type": contentType ?? "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        committed = true;
      }
    };
    if (output === undefined) { commit(); return response.write(bytes); }
    return output.emit(bytes, () => { commit(); return response.write(bytes); });
  };
  let settlementReported = false;
  const reportSettlement = (settlementClass: StreamSettlementClass, error?: unknown): void => {
    if (settlementReported) return;
    settlementReported = true;
    console.error(JSON.stringify({
      event: "model_stream_settlement",
      settlementClass,
      outputStarted: started,
      responseHeadObserved: given !== undefined,
      responseCompletedObserved: responseCompleted,
      doneMarkerObserved: doneMarker,
      downstreamClosed: response.destroyed,
      validForwardedEventCount,
      responseDoneObserved,
      lastEventClass,
      lastEventContractValid,
      ...(error instanceof OutboundTransportError ? { transportCode: error.code ?? "none", transportPhase: error.phase ?? "none", dispatch: error.dispatch } : {}),
    }));
  };
  try {
    const answer = await forward(call, token, principal, stop, {
      head: (status, upstreamContentType, providerRequestId) => {
        given = status;
        savedProviderRequestId = providerRequestId;
        rejected = status < 200 || status > 299;
        if (rejected) return;
        if (upstreamContentType === undefined) return;
        contentType = upstreamContentType;
        eventStream = upstreamContentType.startsWith("text/event-stream");
      },
      chunk: (bytes) => {
        if (rejected) return true;
        const outgoingParts: Buffer[] = [];
        const sse = contentType?.startsWith("text/event-stream") === true;
        if (sse) {
          incoming.push(bytes);
          // Thrown rather than aborted: the transport then closes the read without an error, which an
          // abort raised after the upstream already ended would leave on a socket no one listens to.
          if (malformed) throw new Error("the model stream failed");
          // The shared parser frames input; compatibility conversion owns its
          // own conversion state and receives only complete frames.
          outgoingParts.push(...converted.splice(0));
          // Native relay uses the framed bytes captured by the parser. The
          // parser callback does not retain a second output queue, so native
          // streams continue to use the original bytes only when the chunk is
          // already a complete frame; partial frames wait for conversion.
          if (rewrite === undefined) outgoingParts.push(...framed.splice(0));
        } else {
          bodyChunks.push(bytes);
          return true;
        }
        const outgoing = Buffer.concat(outgoingParts);
        // A partial SSE record is intentionally held until its delimiter
        // arrives. That consumes no downstream capacity, so it must not
        // tell the upstream to pause waiting for a drain event that cannot
        // happen before this very record is completed.
        if (outgoing.byteLength === 0) return true;
        const open = !response.destroyed;
        const accepted = write(outgoing);
        started = true;
        if (open && responseCompleted && completedValid) completedForwarded = true;
        return accepted;
      },
      drain: () => waitForRoom(response),
      done: () => passesResponses ? responseCompleted && doneMarker : rewrite?.done() ?? doneMarker,
    }, undefined, assertDispatchable);
    if (rejected) {
      if (output === undefined) send(response, given ?? 502, failure("The model upstream rejected the request.", "upstream_rejected"));
      return { status: given, outputStarted: started, completed: false, body: Buffer.from(answer.body), providerRequestId: savedProviderRequestId ?? providerRequestId(answer.headers), usage: mergeUsage(usage, usageFromBody(answer.body)), retryAfterMs: retryAfterMs(answer.headers) };
    }
    incoming.finish();
    if (malformed) {
      reportSettlement(explicitFailure ?? "malformed_frame");
      return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage, failure: failurePayload };
    }
    if (!eventStream && bodyChunks.length > 0) {
      const body = Buffer.concat(bodyChunks);
      const text = body.toString("utf8");
      usage = mergeUsage(usage, usageFromBody(text));
      if (bodyRefuses(text)) return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
      const outgoing = rewrite === undefined ? body : rewrite.push(body);
      if (outgoing.byteLength > 0) {
        const accepted = write(outgoing);
        started = true;
        if (!accepted) await waitForRoom(response);
      }
    }
    if (rewrite === undefined && framed.length > 0) {
      const accepted = write(Buffer.concat(framed.splice(0)));
      started = true;
      if (!accepted) await waitForRoom(response);
    }
    const final = rewrite?.finish();
    if (final !== undefined && final.byteLength > 0) {
      if (buffer) chunks.push(final);
      else {
        const accepted = write(final);
        started = true;
        if (!accepted) await waitForRoom(response);
      }
    }
    if (!buffer && output !== undefined) output.finishStream(contentType ?? "text/event-stream");
    if ((call.path === "/responses" || call.path === "/responses/compact") && (explicitFailure !== undefined || !responseCompleted)) reportSettlement(explicitFailure ?? "upstream_eof_incomplete");
    const completed: RelayAnswer = { status: given, outputStarted: started, completed: true, providerRequestId: savedProviderRequestId ?? providerRequestId(answer.headers), usage, retryAfterMs: retryAfterMs(answer.headers) };
    if (buffer) {
      completed.body = Buffer.concat(chunks);
      completed.contentType = contentType;
    }
    return completed;
  } catch (error) {
    // Preserve failures proven before dispatch for Catalogue's bounded
    // retry grammar. Once output has started, or once the request may have
    // left Connect, the outer transport maps the error to effect_unknown.
    if (!started && error instanceof OutboundTransportError && error.dispatch === "not_sent") { reportSettlement("transport_error", error); throw error; }
    if (!started && (error instanceof ModelDispatchabilityError || error instanceof EndpointRefusal && error.dispatch === "not_sent")) throw error;
    // Codex hangs up once it holds a valid response.completed, while an
    // upstream that sends no [DONE] is still open. That answer was whole.
    if (completedForwarded && rewrite === undefined && (call.path === "/responses" || call.path === "/responses/compact") && explicitFailure === undefined && !malformed && response.destroyed && !(error instanceof EndpointRefusal)) {
      try {
        output?.finishStream(contentType ?? "text/event-stream");
        reportSettlement("response_completed");
        return { status: given, outputStarted: started, completed: true, providerRequestId: savedProviderRequestId, usage };
      } catch { /* An answer that cannot be replayed is not settled. */ }
    }
    const settlementClass = explicitFailure
      ?? (malformed ? "malformed_frame"
        : error instanceof EndpointRefusal && error.kind === "upstream_incomplete" ? "upstream_eof_incomplete"
          : error instanceof EndpointRefusal && error.kind === "invalid_grant" ? "authority_expired"
            : error instanceof EndpointRefusal && error.kind === "upstream_unsafe" ? "guard_refusal"
              : response.destroyed ? "downstream_closed"
                : error instanceof OutboundTransportError ? "transport_error"
                  : "unexpected");
    reportSettlement(settlementClass, error);
    if (started && !buffer) response.destroy();
    else if (output === undefined && error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind));
    else if (output === undefined) send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
    return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage, failure: failurePayload };
  }
};
