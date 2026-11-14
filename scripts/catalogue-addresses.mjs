#!/usr/bin/env node
/* Carries the address each catalogue service answers on from integrations.sh
   into apps/web/vendor/integrations.js. The first snapshot kept each
   service's spec counts and dropped the addresses, so almost every row had to
   be added by hand.

   One address per service, and only one Connect can add from the list: an MCP
   server that does not insist on OAuth, then an OpenAPI 3.0 or 3.1 spec (each
   spec is fetched to read its version, because Connect refuses Swagger 2.0),
   then a GraphQL endpoint. A service with none of those gets no address. Nothing
   is made up: every address is the registry's own connectUrl.

   node scripts/catalogue-addresses.mjs [path to a saved api.json] */
import { readFile, writeFile } from "node:fs/promises";

const vendorPath = new URL("../apps/web/vendor/integrations.js", import.meta.url);
const registryUrl = "https://integrations.sh/api.json";

const registry = process.argv[2]
  ? JSON.parse(await readFile(process.argv[2], "utf8"))
  : await (await fetch(registryUrl, { signal: AbortSignal.timeout(30_000) })).json();
const { SERVICES } = await import(`${vendorPath.href}?at=${Date.now()}`);

const usable = (address) => {
  if (typeof address !== "string" || /[{}$<>\s]/.test(address)) return false;
  try {
    const url = new URL(address);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.hostname.includes(".");
  } catch { return false; }
};

const byDomain = new Map();
const byName = new Map();
for (const surface of registry.data) {
  byDomain.set(surface.domain, [...(byDomain.get(surface.domain) ?? []), surface]);
  const name = surface.name.toLowerCase();
  byName.set(name, [...(byName.get(name) ?? []), surface]);
}

const specVersion = async (address) => {
  try {
    const response = await fetch(address, { headers: { range: "bytes=0-65535" }, signal: AbortSignal.timeout(20_000) });
    const head = (await response.text()).slice(0, 65_536);
    return /["']?openapi["']?\s*:\s*["']?3\.[01]\b/.test(head) ? "3" : "other";
  } catch { return "unreachable"; }
};
const versions = new Map();
const isOpenApi3 = async (address) => {
  if (!versions.has(address)) versions.set(address, specVersion(address));
  return (await versions.get(address)) === "3";
};

const rank = { mcp: 0, openapi: 1, graphql: 2 };
const addressFor = async ([name, domain]) => {
  const surfaces = byDomain.get(domain) ?? byName.get(name.toLowerCase()) ?? [];
  const candidates = surfaces
    .filter((s) => s.kind in rank && usable(s.connectUrl) && s.auth?.kind !== "oauth")
    .sort((a, b) => rank[a.kind] - rank[b.kind]);
  for (const s of candidates) if (s.kind !== "openapi" || await isOpenApi3(s.connectUrl)) return [s.kind, s.connectUrl];
  return null;
};

/* A few dozen at a time, so the spec fetches do not hammer one host. */
const addresses = [];
for (let at = 0; at < SERVICES.length; at += 32) {
  addresses.push(...await Promise.all(SERVICES.slice(at, at + 32).map(addressFor)));
}

const line = ([name, domain, counts, mark, hint, aisle], address) =>
  `  [${[JSON.stringify(name), JSON.stringify(domain), `[${counts.join(", ")}]`, JSON.stringify(mark), JSON.stringify(hint), aisle,
    ...(address ? [JSON.stringify(address)] : [])].join(",")}],`;
const text = await readFile(vendorPath, "utf8");
const start = text.indexOf("export const SERVICES = [\n");
const end = text.lastIndexOf("];");
const rows = SERVICES.map((row, at) => line(row, addresses[at])).join("\n");
await writeFile(vendorPath, `${text.slice(0, start)}export const SERVICES = [\n${rows}\n${text.slice(end)}`);
console.log(`${addresses.filter(Boolean).length} of ${SERVICES.length} services carry an address`);
