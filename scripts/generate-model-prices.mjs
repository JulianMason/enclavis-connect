import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * Writes the built-in price copy Connect falls back to when it cannot reach
 * models.dev: the providers Connect routes to, and each priced model's cost.
 * Run with a saved copy of https://models.dev/api.json:
 *   node scripts/generate-model-prices.mjs <api.json>
 */
const source = process.argv[2];
if (source === undefined) { console.error("usage: node scripts/generate-model-prices.mjs <models.dev api.json>"); process.exit(2); }
const folder = new URL("../packages/connect/src/internal/persistence/", import.meta.url);
const raw = readFileSync(source);
const feed = JSON.parse(raw.toString("utf8"));
const routed = [...new Set(Object.values(JSON.parse(readFileSync(new URL("model-price-endpoints.json", folder), "utf8"))))].sort();
const kept = ["input", "output", "cache_read", "cache_write", "reasoning", "tiers", "context_over_200k"];
const byName = ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0);
const modelsOf = (key) => Object.entries(feed[key]?.models ?? {})
  .filter(([, model]) => typeof model?.cost === "object" && model.cost !== null)
  .sort(byName)
  .map(([id, model]) => [id, { cost: Object.fromEntries(Object.entries(model.cost).filter(([field]) => kept.includes(field))) }]);
const providers = Object.fromEntries(routed.map((key) => [key, { models: Object.fromEntries(modelsOf(key)) }]));
const revision = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
writeFileSync(new URL("model-prices-snapshot.json", folder), `${JSON.stringify({ revision, providers })}\n`);
console.log(`${routed.length} providers, ${Object.values(providers).reduce((sum, provider) => sum + Object.keys(provider.models).length, 0)} models, ${revision}`);
