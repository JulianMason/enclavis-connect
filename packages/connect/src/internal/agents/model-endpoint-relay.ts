import type { ServerResponse } from "node:http";
import { ModelDispatchabilityError, type ModelOutputObserverV1, type ModelUsageV1 } from "../../catalogue/model-delivery.js";
import { OutboundTransportError } from "../upstream/http-request.js";
import { createIncrementalModelEventParser } from "./model-contract.js";
import { EndpointRefusal, bodyRefuses, failure, mergeUsage, providerRequestId, retryAfterMs, send, usageFromBody, usageFromEventValue, waitForRoom, type AuthenticatedPrincipal, type Relay, type RelayAnswer, type UpstreamCallV1 } from "./model-endpoint-primitives.js";
import { classifyStreamEvent, streamFailureOf, type StreamEventClass, type StreamFailureClass, type StreamSettlementClass } from "./model-stream-settlement.js";
import type { ModelStreamRewriter } from "./opencode-responses-compat.js";
import { isWireText } from "./wire-value.js";

/** Sends one settled call upstream under its pass, optionally relaying its stream as it arrives. */
export type ModelForward = (call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, relay?: Relay, bufferedSse?: boolean, assertDispatchable?: () => void) => Promise<{ status: number; headers: Readonly<Record<string, string>>; body: string }>;

/** Relays a stream progressively while Catalogue captures its durable result. */
export const relayModelAnswer = async (forward: ModelForward, response: ServerResponse, call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, rewrite?: ModelStreamRewriter, buffer = false, output?: ModelOutputObserverV1, assertDispatchable?: () => void): Promise<RelayAnswer> => {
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
      if (failed !== undefined) { explicitFailure = failed; malformed = true; }
    }
    if ((event.kind === "data" || event.kind === "terminal") && event.payload !== undefined) usage = mergeUsage(usage, usageFromEventValue(event.payload));
    if (event.kind === "terminal" && event.event === "response.completed") { responseCompleted = true; completedValid = lastEventContractValid; }
    if (event.kind === "terminal" && event.event === undefined) doneMarker = true;
    if (!malformed) {
      validForwardedEventCount += 1;
      if (rewrite !== undefined) converted.push(rewrite.pushEvent(event));
      else framed.push(event.raw);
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
  const reportSettlement = (settlementClass: StreamSettlementClass): void => {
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
          if (malformed) { stop.abort(); return true; }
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
        done: () => call.path === "/responses" || call.path === "/responses/compact" ? responseCompleted && doneMarker : rewrite?.done() ?? doneMarker,
    }, buffer, assertDispatchable);
    if (rejected) {
      if (output === undefined) send(response, given ?? 502, failure("The model upstream rejected the request.", "upstream_rejected"));
      return { status: given, outputStarted: started, completed: false, body: Buffer.from(answer.body), providerRequestId: savedProviderRequestId ?? providerRequestId(answer.headers), usage: mergeUsage(usage, usageFromBody(answer.body)), retryAfterMs: retryAfterMs(answer.headers) };
    }
    incoming.finish();
    if (malformed) {
      reportSettlement(explicitFailure ?? "malformed_frame");
      return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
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
    if (!started && (error instanceof OutboundTransportError && error.dispatch === "not_sent" || error instanceof ModelDispatchabilityError || error instanceof EndpointRefusal && error.dispatch === "not_sent")) throw error;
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
    reportSettlement(settlementClass);
    if (started && !buffer) response.destroy();
    else if (output === undefined && error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind));
    else if (output === undefined) send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
    return { status: given, outputStarted: started, completed: false, providerRequestId: savedProviderRequestId, usage };
  }
};
