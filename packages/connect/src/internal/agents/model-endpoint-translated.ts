import type { ServerResponse } from "node:http";
import type { ModelOutputObserverV1, ModelPhysicalResultV1, ModelUsageV1 } from "../../catalogue/model-delivery.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import type { EndpointWitness } from "./canary-witness.js";
import { responseFailureOf } from "./codex-chat-compat.js";
import { modelDialects, type DialectCallV1, type DialectPlanV1, type ModelDialectV1 } from "./model-dialects.js";
import { noteAnswerShape } from "../reports/report-faults.js";
import { relayModelAnswer, type ModelForward } from "./model-endpoint-relay.js";
import type { AuthenticatedPrincipal, UpstreamCallV1 } from "./model-endpoint-primitives.js";
import { codexFailureEvidence, codexFailureStatus, limitsAccount, pricedJson, providerErrorCode, providerRefusal, providerRequestId, retryAfterMs, usageFromBody } from "./model-usage.js";
import { composeRewriters, type ModelConversionFailure, type ModelStreamRewriter } from "./opencode-responses-compat.js";
import type { WireObject } from "./wire-value.js";

/** One model call Connect answers in a dialect other than the one its upstream speaks. */
export interface TranslatedCallV1 {
  readonly forward: ModelForward;
  readonly response: ServerResponse;
  readonly call: UpstreamCallV1;
  readonly token: string | undefined;
  readonly principal: AuthenticatedPrincipal;
  readonly stop: AbortController;
  readonly output: ModelOutputObserverV1;
  readonly assertDispatchable: () => void;
  readonly witness: EndpointWitness | undefined;
  readonly connection: ModelConnectionRow;
  readonly plan: DialectPlanV1;
  readonly dialect: DialectCallV1;
  readonly withoutStreamUsage: (status: number | undefined, body: string | Buffer | undefined) => UpstreamCallV1 | undefined;
  readonly usageRetried: () => void;
  readonly rememberRefusal: () => void;
  readonly refuse: (text: string | undefined) => void;
  /** What the provider said when it refused, for the agent to read. */
  readonly observeFailure: (failure: ModelConversionFailure | undefined) => void;
  /** What Connect charges for this answer, put in the usage it carries. */
  readonly cost: (usage: ModelUsageV1 | undefined) => WireObject;
}

interface AnswerFactsV1 {
  readonly providerRequestId: string | undefined;
  readonly usage: ModelUsageV1 | undefined;
  readonly retryAfterMs: number | undefined;
}

/** A stream that fails before it has said anything writes nothing, so the call ends as refused, as a buffered one does. */
const quietFailure = (inner: ModelStreamRewriter): ModelStreamRewriter => {
  let spoken = false;
  const pass = (bytes: Buffer): Buffer => {
    if (!spoken && inner.done() && !inner.succeeded()) return Buffer.alloc(0);
    spoken ||= bytes.byteLength > 0;
    return bytes;
  };
  return {
    push: (bytes) => pass(inner.push(bytes)),
    pushEvent: (event) => pass(inner.pushEvent(event)),
    finish: () => pass(inner.finish()),
    done: () => inner.done(),
    succeeded: () => inner.succeeded(),
    failure: () => inner.failure?.(),
  };
};

/** The upstream's stream turned into Chat, then into the dialect the client asked in. */
const rewriterFor = (c: TranslatedCallV1): ModelStreamRewriter => {
  const decoder = c.plan.upstream.decoder(c.dialect);
  const encoder = c.plan.answeredIn.encoder(c.dialect);
  if (encoder === undefined) return quietFailure(decoder!);
  return quietFailure(decoder === undefined ? encoder : composeRewriters(decoder, encoder));
};

/** An answer the upstream refused with a status of its own. */
const providerRejected = (c: TranslatedCallV1, status: number, body: string, facts: AnswerFactsV1): ModelPhysicalResultV1 => {
  // A past tool call Gemini refuses for its lost signature is answered with that cause, typed as a dialect gap.
  const refusedDialect = c.plan.upstream.refusal?.(c.connection.label, status, body);
  c.refuse(refusedDialect);
  const refusal = providerRefusal(c.connection, body);
  c.observeFailure(refusal.said);
  return {
    outcome: "provider_rejected",
    status,
    accountLimited: refusal.accountLimited,
    retryAfterMs: facts.retryAfterMs,
    providerRequestId: facts.providerRequestId,
    usage: facts.usage,
    noEffectEvidence: providerErrorCode(c.connection, c.call.path, body),
    ...(refusedDialect === undefined ? {} : { message: refusedDialect }),
  };
};

/** An answer that failed before any of it went out, read as a refusal. */
const refusedBeforeOutput = (c: TranslatedCallV1, failure: ModelConversionFailure | undefined, facts: AnswerFactsV1): ModelPhysicalResultV1 => ({
  outcome: "provider_rejected",
  status: codexFailureStatus(failure),
  message: "The model did not answer.",
  accountLimited: limitsAccount(c.connection, [failure?.code, failure?.type]),
  retryAfterMs: facts.retryAfterMs ?? failure?.retryAfterMs,
  noEffectEvidence: codexFailureEvidence(c.connection, failure),
  providerRequestId: facts.providerRequestId,
  usage: facts.usage,
});

/** A streamed answer relayed through its rewriters event by event, as the upstream sends it. */
const answerStreaming = async (c: TranslatedCallV1): Promise<ModelPhysicalResultV1> => {
  const { forward, response, call, token, principal, stop, output, assertDispatchable } = c;
  let rewrite = rewriterFor(c);
  let relayed = await relayModelAnswer(forward, response, call, token, principal, stop, rewrite, output, assertDispatchable, false, c.cost);
  const retry = relayed.outputStarted ? undefined : c.withoutStreamUsage(relayed.status, relayed.body);
  if (retry !== undefined) {
    rewrite = rewriterFor(c);
    relayed = await relayModelAnswer(forward, response, retry, token, principal, stop, rewrite, output, assertDispatchable, false, c.cost);
    c.usageRetried();
  }
  const facts: AnswerFactsV1 = { providerRequestId: relayed.providerRequestId, usage: relayed.usage, retryAfterMs: relayed.retryAfterMs };
  if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) {
    return providerRejected(c, relayed.status, relayed.body?.toString("utf8") ?? "", facts);
  }
  if (relayed.completed && relayed.outputStarted && rewrite.succeeded()) {
    c.witness?.saw(token, "model", c.dialect.model);
    c.rememberRefusal();
    return { outcome: "completed", completion: "stream", providerRequestId: facts.providerRequestId, usage: facts.usage };
  }
  // A stream that failed before any output went out is a refusal, as the buffered call reads it.
  if (!relayed.outputStarted && (relayed.failure !== undefined || rewrite.done() && !rewrite.succeeded())) {
    // Connect's own words for the failure, when it wrote them, are shown as a provider's would be.
    const own = rewrite.failure?.();
    const failure = own ?? responseFailureOf(relayed.failure);
    if (c.plan.upstream.showsFailure || own !== undefined) c.observeFailure(failure);
    return refusedBeforeOutput(c, failure, facts);
  }
  if (relayed.completed && relayed.failure === undefined && !rewrite.succeeded()) unreadable(c, relayed.body);
  return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: facts.providerRequestId, usage: facts.usage };
};

const dialectName = (dialect: ModelDialectV1): string => Object.entries(modelDialects).find(([, known]) => known === dialect)?.[0] ?? "unknown";
/* A 2xx answer Connect could not carry between the two dialects. A repeat on the same route becomes a report. */
const unreadable = (c: TranslatedCallV1, body: string | Buffer | undefined): void =>
  noteAnswerShape({ provider: c.connection.provider, askedIn: dialectName(c.plan.askedIn), upstream: dialectName(c.plan.upstream), answeredIn: dialectName(c.plan.answeredIn) }, body);

/** A whole answer read in the upstream's dialect and written in the client's. */
const answerWhole = async (c: TranslatedCallV1): Promise<ModelPhysicalResultV1> => {
  const { forward, call, token, principal, stop, output, assertDispatchable, plan, dialect } = c;
  const terminal = plan.upstream.wholeTerminal;
  let answer = await forward(call, token, principal, stop, undefined, terminal, assertDispatchable);
  const retry = c.withoutStreamUsage(answer.status, answer.body);
  if (retry !== undefined) {
    answer = await forward(retry, token, principal, stop, undefined, terminal, assertDispatchable);
    c.usageRetried();
  }
  const facts: AnswerFactsV1 = { providerRequestId: providerRequestId(answer.headers), usage: usageFromBody(answer.body), retryAfterMs: retryAfterMs(answer.headers, call.connection, answer.status, answer.body) };
  if (answer.status < 200 || answer.status > 299) return providerRejected(c, answer.status, answer.body, facts);
  const lost: ModelPhysicalResultV1 = { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: facts.providerRequestId, usage: facts.usage };
  const whole = plan.upstream.decodeWhole(answer.body, dialect);
  if (whole.kind === "rejected") {
    c.observeFailure(whole.failure);
    return refusedBeforeOutput(c, whole.failure, facts);
  }
  if (whole.kind === "lost") { unreadable(c, answer.body); return lost; }
  const written = plan.answeredIn.encodeWhole(whole, dialect);
  if (written.kind === "failed") { unreadable(c, answer.body); return { ...lost, reason: written.reason }; }
  output.completeJson(pricedJson(written.json, c.cost(facts.usage)));
  c.witness?.saw(token, "model", dialect.model);
  c.rememberRefusal();
  return { outcome: "completed", completion: "json", providerRequestId: facts.providerRequestId, usage: facts.usage };
};

/** A call carried between two dialects, streamed or whole as the client asked. */
export const answerTranslated = (c: TranslatedCallV1): Promise<ModelPhysicalResultV1> =>
  c.dialect.streaming ? answerStreaming(c) : answerWhole(c);
