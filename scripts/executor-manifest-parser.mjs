import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const lineOf = (content, offset) => content.slice(0, offset).split("\n").length;
const sourceRead = (checkout, path) => readFileSync(join(checkout, path), "utf8");
const sourceDigest = (checkout, path) => createHash("sha256").update(readFileSync(join(checkout, path))).digest("hex");

export const EXECUTOR_PRESET_FILES = [
  ["openapi", "packages/plugins/openapi/src/sdk/presets.ts"],
  ["graphql", "packages/plugins/graphql/src/sdk/presets.ts"],
  ["mcp", "packages/plugins/mcp/src/sdk/presets.ts"],
  ["google_discovery", "packages/plugins/openapi/src/providers/google/presets.ts"],
  ["microsoft_graph", "packages/plugins/openapi/src/providers/microsoft/presets.ts"],
];

export const parsePresetRecords = (checkout) => {
  const entries = [];
  for (const [category, path] of EXECUTOR_PRESET_FILES) {
    const content = sourceRead(checkout, path);
    const matches = [...content.matchAll(/\bid:\s*["']([^"']+)["']/g)];
    if (matches.length === 0) throw new Error(`${path}: no stable preset record ids extracted`);
    for (const match of matches) {
      const line = lineOf(content, match.index ?? 0);
      entries.push({ category, capability_id: `${category}:${match[1]}`, locators: [{ path, line, suffix: `:preset=${match[1]}` }] });
    }
  }
  const expectedCounts = { openapi: 19, graphql: 5, mcp: 14, google_discovery: 21, microsoft_graph: 27 };
  for (const [category, expected] of Object.entries(expectedCounts)) {
    const actual = entries.filter((entry) => entry.category === category).length;
    if (actual !== expected) throw new Error(`${category}: preset registry changed; expected ${expected}, got ${actual}`);
  }
  return entries;
};

/**
 * This deliberately reads only the literal records that make up Executor's
 * public preset registries.  It is not a TypeScript evaluator: accepting an
 * arbitrary expression here would turn a pinned source change into silently
 * different Connect configuration.  A changed registry shape instead fails
 * generation, where the new source semantics can be reviewed explicitly.
 */
const objectAt = (content, offset, path) => {
  const start = content.lastIndexOf("{", offset);
  if (start < 0) throw new Error(`${path}: preset has no containing object`);
  let quote;
  let escaped = false;
  let depth = 0;
  for (let index = start; index < content.length; index += 1) {
    const character = content[index];
    if (quote !== undefined) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") { quote = character; continue; }
    if (character === "{") depth += 1;
    if (character === "}") {
      depth -= 1;
      if (depth === 0) return content.slice(start, index + 1);
    }
  }
  throw new Error(`${path}: preset object is not closed`);
};

const literal = (object, field) => {
  const match = new RegExp(`\\b${field}:\\s*["']([^"']+)["']`).exec(object);
  return match?.[1];
};

const googleDiscoveryUrl = (object) => {
  const direct = literal(object, "url");
  if (direct !== undefined) return direct;
  const match = /\burl:\s*gd\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*\)/.exec(object);
  return match === null ? undefined : `https://www.googleapis.com/discovery/v1/apis/${match[1]}/${match[2]}/rest`;
};

const presetProtocol = (category) => ({
  openapi: "openapi",
  graphql: "graphql",
  mcp: "mcp",
  google_discovery: "discovery",
  microsoft_graph: "openapi",
}[category]);

const addressWithoutCredentials = (value) => {
  try {
    const url = new URL(value);
    return url.username.length === 0 && url.password.length === 0 && url.search.length === 0 && url.hash.length === 0;
  } catch { return false; }
};

/**
 * Produces a bounded, auditable directory record for every source preset.
 * The output represents a Connect mapping, never Executor runtime authority.
 */
export const parsePresetDirectoryRecords = (checkout) => {
  const indexed = new Map(parsePresetRecords(checkout).map((entry) => [entry.capability_id, entry]));
  const records = [];
  for (const [category, path] of EXECUTOR_PRESET_FILES) {
    const content = sourceRead(checkout, path);
    const identifiers = [...content.matchAll(/\bid:\s*["']([^"']+)["']/g)];
    for (const match of identifiers) {
      const id = match[1];
      const capabilityId = `${category}:${id}`;
      const locator = indexed.get(capabilityId)?.locators[0];
      if (locator === undefined) throw new Error(`${path}: ${id} is not in the fail-closed preset registry`);
      const object = objectAt(content, match.index ?? 0, path);
      const name = literal(object, "name");
      const summary = literal(object, "summary");
      if (name === undefined || summary === undefined) throw new Error(`${path}: ${id} is missing a literal name or summary`);
      const protocol = presetProtocol(category);
      if (protocol === undefined) throw new Error(`${path}: ${id} has no Connect protocol mapping`);
      const endpoint = category === "graphql" || category === "mcp"
        ? literal(object, "endpoint")
        : category === "google_discovery" ? googleDiscoveryUrl(object)
          : category === "microsoft_graph" ? "https://raw.githubusercontent.com/microsoftgraph/msgraph-metadata/f54f11b60956ea7b185ca0447b2b80805836ec7b/openapi/v1.0/openapi.yaml"
            : literal(object, "url");
      const setupRequired = category === "microsoft_graph" || category === "google_discovery";
      const reason = setupRequired
        ? "oauth_client_id_required"
        : literal(object, "transport") === "stdio"
          ? "local_stdio_transport_not_supported"
          : endpoint === undefined
            ? "preset_has_no_remote_address"
            : !addressWithoutCredentials(endpoint)
              ? "preset_address_requires_query_or_fragment"
              : undefined;
      const status = setupRequired ? "setup_required" : reason === undefined ? "ready" : "unsupported";
      records.push({
        capability_id: capabilityId,
        category,
        preset_id: id,
        protocol,
        name,
        summary,
        ...(endpoint !== undefined && status !== "unsupported" ? { source: endpoint } : {}),
        ...(literal(object, "icon") === undefined ? {} : { icon: literal(object, "icon") }),
        ...(category === "google_discovery" ? { oauth_audience: literal(object, "oauthAudience") ?? "unknown" } : {}),
        status,
        ...(reason === undefined ? {} : { reason }),
        source_locator: `${locator.path}#L${locator.line}`,
        source_digest: sourceDigest(checkout, path),
      });
    }
  }
  if (records.length !== indexed.size) throw new Error(`directory parser extracted ${records.length} records, expected ${indexed.size}`);
  const unique = new Set(records.map((record) => record.capability_id));
  if (unique.size !== records.length) throw new Error("directory parser emitted duplicate capability ids");
  return records.sort((a, b) => a.capability_id.localeCompare(b.capability_id));
};
