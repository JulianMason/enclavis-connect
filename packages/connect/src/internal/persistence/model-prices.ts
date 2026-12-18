import type { DatabaseSync } from "node:sqlite";
import { vertexClaudeAddress } from "../upstream/model-probe.js";
import type { ModelUsageV1 } from "./invocation-store.js";
import endpoints from "./model-price-endpoints.json" with { type: "json" };
import snapshot from "./model-prices-snapshot.json" with { type: "json" };

/** Dollars per million tokens. */
interface Rates { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly cacheWrite?: number; readonly reasoning?: number }
/** A model's rates, and the rates that apply instead once the prompt is longer than a tier's size. */
export interface ModelPrice extends Rates { readonly tiers: readonly (Rates & { readonly above: number })[] }
export interface ModelPriceRow { readonly provider: string; readonly model: string; readonly price: ModelPrice }
/** The price an attempt was estimated from, and the figures worked out from it then. */
export interface AttemptPriceV1 { readonly source: "feed" | "built_in"; readonly revision: string; readonly estimatedCostUsd?: number; readonly cacheSavingsUsd?: number }

type Loose = Readonly<Record<string, unknown>>;
const isLoose = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const rate = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1_000_000 ? value : undefined;
const ratesOf = (cost: unknown): Rates | undefined => {
  if (!isLoose(cost)) return undefined;
  const input = rate(cost.input), output = rate(cost.output), cacheRead = rate(cost.cache_read), cacheWrite = rate(cost.cache_write), reasoning = rate(cost.reasoning);
  if (input === undefined || output === undefined) return undefined;
  return { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }), ...(reasoning === undefined ? {} : { reasoning }) };
};

/** A models.dev cost. Its older context_over_200k field is a tier past 200,000 prompt tokens. */
const priceOf = (cost: unknown): ModelPrice | undefined => {
  const base = ratesOf(cost);
  if (base === undefined || !isLoose(cost)) return undefined;
  const listed: readonly unknown[] = Array.isArray(cost.tiers) ? cost.tiers : isLoose(cost.context_over_200k) ? [{ ...cost.context_over_200k, tier: { type: "context", size: 200_000 } }] : [];
  const tiers = listed.flatMap((tier) => {
    const rates = ratesOf(tier), over = isLoose(tier) && isLoose(tier.tier) && tier.tier.type === "context" ? rate(tier.tier.size) : undefined;
    return rates === undefined || over === undefined ? [] : [{ ...rates, above: over }];
  }).sort((left, right) => left.above - right.above);
  return { ...base, tiers };
};

/** The provider each model connection's address bills through, as models.dev names it. */
const providerKeys: Readonly<Record<string, string>> = endpoints;
export const routedPriceProviders: readonly string[] = [...new Set(Object.values(providerKeys))];
/**
 * Where a connection's price is listed, and by how much its location raises it. Claude on Vertex AI
 * is listed under Vertex at the global price; any other location bills 10% more, and an hour's
 * cache write is twice input, as at Anthropic (cloud.google.com/model-garden/partner-models/pricing,
 * read 2026-12-05).
 */
type PriceSource = { readonly provider: string; readonly factor: number; readonly claudeOnVertex: boolean };
const priceSourceOf = (endpoint: string): PriceSource | undefined => {
  try {
    if (vertexClaudeAddress.test(endpoint)) return { provider: "google-vertex", factor: /\/locations\/global\/publishers\//.test(endpoint) ? 1 : 1.1, claudeOnVertex: true };
    const url = new URL(endpoint);
    if (url.protocol !== "https:") return undefined;
    const provider = providerKeys[`${url.host.replace(/^bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com$/, "bedrock-runtime.*.amazonaws.com")}${url.pathname.replace(/\/+$/, "")}`];
    return provider === undefined ? undefined : { provider, factor: 1, claudeOnVertex: false };
  } catch { return undefined; }
};

/** Vertex lists each Claude under one dated or "@default" name; a call may name it bare or dated. */
const vertexClaudeNames = (model: string, listed: readonly string[]): readonly string[] => {
  const base = model.split("@")[0]!;
  const dated = listed.filter((name) => name.startsWith(`${base}@`) && name !== `${base}@default`).sort().reverse();
  return [...new Set([model, `${base}@default`, ...dated, base])];
};

/** The priced models of the providers Connect routes to, read from a models.dev document. */
export const readPriceFeed = (feed: unknown): readonly ModelPriceRow[] => !isLoose(feed) ? [] : routedPriceProviders.flatMap((provider) => {
  const held = feed[provider], models = isLoose(held) ? held.models : undefined;
  if (!isLoose(models)) return [];
  return Object.entries(models).flatMap(([model, value]) => {
    const price = isLoose(value) && model.length > 0 && model.length <= 256 ? priceOf(value.cost) : undefined;
    return price === undefined ? [] : [{ provider, model, price }];
  });
});

let builtIn: ReadonlyMap<string, ModelPrice> | undefined;
const builtInPrices = (): ReadonlyMap<string, ModelPrice> =>
  builtIn ??= new Map(readPriceFeed(snapshot.providers).map((row) => [`${row.provider}\u0000${row.model}`, row.price] as const));
const builtInPrice = (provider: string, model: string): ModelPrice | undefined => builtInPrices().get(`${provider}\u0000${model}`);

type StoredRow = { readonly input: number; readonly output: number; readonly cache_read: number | null; readonly cache_write: number | null; readonly reasoning: number | null; readonly tiers_json: string; readonly revision: string };
const storedPrice = (db: DatabaseSync, provider: string, model: string): { readonly price: ModelPrice; readonly revision: string } | undefined => {
  // SAFETY: one primary key row with the named columns of model_prices.
  const row = db.prepare("SELECT input_per_million AS input, output_per_million AS output, cache_read_per_million AS cache_read, cache_write_per_million AS cache_write, reasoning_per_million AS reasoning, tiers_json, revision FROM model_prices WHERE provider_key = ? AND model_id = ?").get(provider, model) as StoredRow | undefined;
  if (row === undefined) return undefined;
  const tiers = priceOf({ input: 0, output: 0, tiers: JSON.parse(row.tiers_json) as unknown })?.tiers ?? [];
  const price = ratesOf({ input: row.input, output: row.output, cache_read: row.cache_read ?? undefined, cache_write: row.cache_write ?? undefined, reasoning: row.reasoning ?? undefined });
  return price === undefined ? undefined : { price: { ...price, tiers }, revision: row.revision };
};

/** The revision of the prices last fetched, or nothing before the first good fetch. */
export const storedPriceRevision = (db: DatabaseSync): string | undefined => (db.prepare("SELECT revision FROM model_prices LIMIT 1").get() as { revision: string } | undefined)?.revision;

/** Replaces every stored price with one fetched document's, in one transaction. */
export const storeModelPrices = (db: DatabaseSync, rows: readonly ModelPriceRow[], revision: string, fetchedAt: string): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM model_prices").run();
    const insert = db.prepare("INSERT INTO model_prices (provider_key, model_id, input_per_million, output_per_million, cache_read_per_million, cache_write_per_million, reasoning_per_million, tiers_json, fetched_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const { provider, model, price } of rows) insert.run(provider, model, price.input, price.output, price.cacheRead ?? null, price.cacheWrite ?? null, price.reasoning ?? null, JSON.stringify(price.tiers.map(({ above, ...rates }) => ({ input: rates.input, output: rates.output, cache_read: rates.cacheRead, cache_write: rates.cacheWrite, reasoning: rates.reasoning, tier: { type: "context", size: above } }))), fetchedAt, revision);
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
};

/* What one attempt would cost at these rates, and what its cache saved against paying full input.
   Input counts every prompt token, so fresh input is what the cache neither read nor wrote. Only
   Anthropic's 1 hour and OpenAI's 12 hour writes have an official rate, 2 and 2.5 times input; any
   other long write is charged at the short write rate. Thinking is charged once: apart from the
   answer when the total counts it on top, as Gemini does, else as the part of the output it is. */
const estimate = (provider: string, price: ModelPrice, usage: ModelUsageV1): { readonly cost?: number; readonly savings?: number } => {
  const prompt = usage.inputTokens ?? 0;
  const rates = price.tiers.filter((tier) => prompt > tier.above).at(-1) ?? price;
  const read = usage.cacheReadTokens ?? 0, writes = usage.cacheWriteTokens ?? 0, long = Math.min(usage.cacheWriteLongTokens ?? 0, writes);
  const readRate = rates.cacheRead ?? rates.input, writeRate = rates.cacheWrite ?? rates.input;
  const longRate = provider === "anthropic" ? 2 * rates.input : provider === "openai" && rates.cacheWrite !== undefined ? 2.5 * rates.input : writeRate;
  const output = usage.outputTokens ?? 0, reasoning = usage.reasoningTokens ?? 0;
  const apart = reasoning > 0 && usage.totalTokens !== undefined && usage.totalTokens >= prompt + output + reasoning;
  const thinking = apart ? reasoning : Math.min(reasoning, output);
  const cost = Math.max(0, prompt - read - writes) * rates.input + read * readRate + (writes - long) * writeRate + long * longRate
    + (apart ? output : output - thinking) * rates.output + thinking * (rates.reasoning ?? rates.output);
  const savings = read * (rates.input - readRate) - (writes - long) * (writeRate - rates.input) - long * (longRate - rates.input);
  return {
    ...(usage.inputTokens === undefined && usage.outputTokens === undefined ? {} : { cost: cost / 1_000_000 }),
    ...(usage.cacheReadTokens === undefined && usage.cacheWriteTokens === undefined ? {} : { savings: savings / 1_000_000 }),
  };
};

/** The first-party models.dev provider that makes each model family, by the start of its name. */
const makers: readonly (readonly [RegExp, string])[] = [
  [/^(gpt-|o\d|chatgpt-|codex-)/, "openai"], [/^claude-/, "anthropic"], [/^(gemini-|gemma-)/, "google"], [/^(mistral|magistral|codestral|devstral|ministral|pixtral)/, "mistral"],
  [/^grok-/, "xai"], [/^deepseek-/, "deepseek"], [/^kimi-/, "moonshotai"], [/^glm-/, "zai"], [/^minimax-/i, "minimax"], [/^(qwen|qwq)/, "alibaba"], [/^command-/, "cohere"], [/^sonar/, "perplexity"],
];
/** Of the providers listing one model name, its maker's price, else the one price all agree on; nothing when they differ. */
const agreedPrice = (listed: readonly (readonly [string, ModelPrice])[], model: string): readonly [string, ModelPrice] | undefined => {
  const maker = makers.find(([names]) => names.test(model))?.[1];
  const first = listed.find(([provider]) => provider === maker) ?? listed[0];
  return first !== undefined && (first[0] === maker || listed.every(([, price]) => JSON.stringify(price) === JSON.stringify(first[1]))) ? first : undefined;
};
/**
 * An address that names no provider (another Connect's delegation, a company gateway, a local
 * proxy) is priced by the model's name: from the last fetched prices when they list it, else the
 * copy built in.
 */
const priceByName = (db: DatabaseSync, model: string) => {
  // SAFETY: provider_key values of model_prices rows for one model_id.
  const stored = (db.prepare("SELECT provider_key FROM model_prices WHERE model_id = ?").all(model) as { provider_key: string }[])
    .flatMap(({ provider_key: provider }) => { const row = storedPrice(db, provider, model); return row === undefined ? [] : [[provider, row] as const]; });
  if (stored.length > 0) {
    const found = agreedPrice(stored.map(([provider, row]) => [provider, row.price] as const), model);
    return found === undefined ? undefined : { provider: found[0], source: "feed" as const, revision: stored[0]![1].revision, price: found[1] };
  }
  const kept = [...builtInPrices()].flatMap(([key, price]) => key.endsWith(`\u0000${model}`) ? [[key.slice(0, -model.length - 1), price] as const] : []);
  const found = agreedPrice(kept, model);
  return found === undefined ? undefined : { provider: found[0], source: "built_in" as const, revision: snapshot.revision, price: found[1] };
};

const priceFound = (db: DatabaseSync, connectionId: string, model: string) => {
  const endpoint = (db.prepare("SELECT endpoint FROM model_connections WHERE connection_id = ?").get(connectionId) as { endpoint: string } | undefined)?.endpoint;
  if (endpoint === undefined) return undefined;
  const where = priceSourceOf(endpoint);
  if (where === undefined) return priceByName(db, model);
  const { provider, factor } = where;
  const billsAs = where.claudeOnVertex ? "anthropic" : provider;
  let names: readonly string[] = [model];
  if (where.claudeOnVertex) {
    const base = `${model.split("@")[0]!}@`;
    // SAFETY: model_id values of one provider sharing the name before "@".
    const stored = (db.prepare("SELECT model_id FROM model_prices WHERE provider_key = ? AND substr(model_id, 1, ?) = ?").all(provider, base.length, base) as { model_id: string }[]).map((row) => row.model_id);
    const kept = [...builtInPrices().keys()].flatMap((key) => key.startsWith(`${provider}\u0000${base}`) ? [key.slice(provider.length + 1)] : []);
    names = vertexClaudeNames(model, [...stored, ...kept]);
  }
  const times = <T extends Rates>(rates: T): T => Object.fromEntries(Object.entries(rates).map(([field, value]) => [field, typeof value === "number" && field !== "above" ? value * factor : value])) as T;
  const scaled = (price: ModelPrice): ModelPrice => factor === 1 ? price : { ...times(price), tiers: price.tiers.map(times) };
  for (const name of names) {
    const stored = storedPrice(db, provider, name);
    if (stored !== undefined) return { provider: billsAs, source: "feed" as const, revision: stored.revision, price: scaled(stored.price) };
  }
  for (const name of names) {
    const fallback = builtInPrice(provider, name);
    if (fallback !== undefined) return { provider: billsAs, source: "built_in" as const, revision: snapshot.revision, price: scaled(fallback) };
  }
  return undefined;
};
/** The price this connection's provider lists for the model, or its price by name when the address names no provider; nothing when none is known. */
export const modelPriceOf = (db: DatabaseSync, connectionId: string, model: string): ModelPrice | undefined => priceFound(db, connectionId, model)?.price;

/**
 * OpenAI's speech and transcription prices, which models.dev does not list: dollars per million
 * characters of speech input, per minute of transcribed audio, or per million tokens
 * (developers.openai.com/api/docs/pricing, read 2026-12-05).
 */
const speechRevision = "openai-speech-2026-12-05";
const speechPrices: Readonly<Record<string, { readonly characters?: number; readonly minute?: number; readonly input?: number; readonly output?: number }>> = {
  "tts-1": { characters: 15 }, "tts-1-hd": { characters: 30 }, "gpt-4o-mini-tts": { input: 0.6, output: 12 },
  "whisper-1": { minute: 0.006 }, "gpt-transcribe": { minute: 0.0045 },
  "gpt-4o-transcribe": { input: 2.5, output: 10 }, "gpt-4o-mini-transcribe": { input: 1.25, output: 5 }, "gpt-4o-transcribe-diarize": { input: 2.5, output: 10 },
};
const speechPrice = (db: DatabaseSync, connectionId: string, model: string, usage: ModelUsageV1): AttemptPriceV1 | undefined => {
  const endpoint = (db.prepare("SELECT endpoint FROM model_connections WHERE connection_id = ?").get(connectionId) as { endpoint: string } | undefined)?.endpoint;
  if (endpoint === undefined || priceSourceOf(endpoint)?.provider !== "openai") return undefined;
  const listed = speechPrices[model] ?? speechPrices[model.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  if (listed === undefined) return undefined;
  const cost = listed.minute !== undefined && usage.audioSeconds !== undefined ? usage.audioSeconds / 60 * listed.minute
    : listed.characters !== undefined && usage.inputCharacters !== undefined ? usage.inputCharacters * listed.characters / 1_000_000
      : listed.input !== undefined && listed.output !== undefined ? estimate("openai", { input: listed.input, output: listed.output, tiers: [] }, usage).cost : undefined;
  return cost === undefined ? undefined : { source: "built_in", revision: speechRevision, ...(usage.costUsd === undefined ? { estimatedCostUsd: cost } : {}) };
};

/**
 * Prices one settled attempt from its connection's own provider, or by the model's name when the
 * address names none: the last fetched prices first, then the copy built in. A cost the provider
 * reported is kept as reported and not estimated. Nothing when the provider or model has no known price.
 */
export const priceAttempt = (db: DatabaseSync, connectionId: string, model: string, usage: ModelUsageV1 | undefined): AttemptPriceV1 | undefined => {
  if (usage === undefined) return undefined;
  const found = priceFound(db, connectionId, model);
  if (found === undefined) return speechPrice(db, connectionId, model, usage);
  const { cost, savings } = estimate(found.provider, found.price, usage);
  return { source: found.source, revision: found.revision, ...(usage.costUsd === undefined && cost !== undefined ? { estimatedCostUsd: cost } : {}), ...(savings === undefined ? {} : { cacheSavingsUsd: savings }) };
};

type UnpricedRow = { readonly invocation_id: string; readonly position: number; readonly connection_id: string; readonly upstream_model_id: string; readonly input_tokens: unknown; readonly output_tokens: unknown; readonly total_tokens: unknown; readonly cache_read_tokens: unknown; readonly cache_write_tokens: unknown; readonly cache_write_long_tokens: unknown; readonly reasoning_tokens: unknown };
const count = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * Prices the attempts that settled before Connect knew their model's price: tokens, no reported
 * cost and no price yet. Each is priced exactly as a live attempt is, and marked as priced later
 * ("feed_later", "built_in_later"). Runs in batches of `batch`, each in one transaction, giving
 * way between them; rows with a reported cost or a price are never touched, so it can run again.
 */
export const priceEarlierAttempts = async (db: DatabaseSync, stop: AbortSignal, batch = 200): Promise<{ readonly priced: number; readonly unknown: number }> => {
  let priced = 0, unknown = 0, after: readonly [string, number] = ["", -1];
  // SAFETY: the named columns of invocation_attempts, keyset paged by its primary key.
  const next = db.prepare(`SELECT invocation_id, position, connection_id, upstream_model_id, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cache_write_long_tokens, reasoning_tokens
    FROM invocation_attempts WHERE price_source IS NULL AND cost_usd IS NULL AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL) AND (invocation_id, position) > (?, ?)
    ORDER BY invocation_id, position LIMIT ?`);
  const write = db.prepare("UPDATE invocation_attempts SET estimated_cost_usd = ?, cache_savings_usd = ?, price_source = ?, price_revision = ? WHERE invocation_id = ? AND position = ? AND price_source IS NULL AND cost_usd IS NULL");
  while (!stop.aborted) {
    db.exec("BEGIN IMMEDIATE");
    let rows: readonly UnpricedRow[];
    try {
      rows = next.all(after[0], after[1], batch) as UnpricedRow[];
      for (const row of rows) {
        const usage: ModelUsageV1 = Object.fromEntries(Object.entries({ inputTokens: row.input_tokens, outputTokens: row.output_tokens, totalTokens: row.total_tokens, cacheReadTokens: row.cache_read_tokens, cacheWriteTokens: row.cache_write_tokens, cacheWriteLongTokens: row.cache_write_long_tokens, reasoningTokens: row.reasoning_tokens }).flatMap(([key, value]) => { const tokens = count(value); return tokens === undefined ? [] : [[key, tokens]]; }));
        const price = priceAttempt(db, row.connection_id, row.upstream_model_id, usage);
        if (price?.estimatedCostUsd === undefined) { unknown += 1; continue; }
        priced += Number(write.run(price.estimatedCostUsd, price.cacheSavingsUsd ?? null, `${price.source}_later`, price.revision, row.invocation_id, row.position).changes);
      }
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
    const last = rows.at(-1);
    if (rows.length < batch || last === undefined) break;
    after = [last.invocation_id, last.position];
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { priced, unknown };
};
