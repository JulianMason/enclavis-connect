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

   Every address must pass the app's own catalogue rule
   (apps/web/src/data/catalogue-address.ts): https on the standard port, no
   user info, no template marks, no IP literal and no local host name. The app
   runs the same rule again when a row is used. Spec probes refuse redirects
   and read at most 64 KB. An OpenAPI row records its exact version, 3.0 or
   3.1, because the app maps only those two to an OpenAPI connection.

   node scripts/catalogue-addresses.mjs [path to a saved api.json] */
import { readFile, writeFile } from "node:fs/promises";

import { catalogueAddress } from "../apps/web/src/data/catalogue-address.ts";

const vendorPath = new URL("../apps/web/vendor/integrations.js", import.meta.url);
const registryUrl = "https://integrations.sh/api.json";

const registry = process.argv[2]
  ? JSON.parse(await readFile(process.argv[2], "utf8"))
  : await (await fetch(registryUrl, { signal: AbortSignal.timeout(30_000) })).json();
const { SERVICES } = await import(`${vendorPath.href}?at=${Date.now()}`);

const usable = (address) => catalogueAddress(address) !== undefined;

const byDomain = new Map();
const byName = new Map();
for (const surface of registry.data) {
  byDomain.set(surface.domain, [...(byDomain.get(surface.domain) ?? []), surface]);
  const name = surface.name.toLowerCase();
  byName.set(name, [...(byName.get(name) ?? []), surface]);
}

const PROBE_BYTES = 65_536;
const specVersion = async (address) => {
  try {
    const response = await fetch(address, { redirect: "error", headers: { range: `bytes=0-${PROBE_BYTES - 1}` }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok || !response.body) return "unreachable";
    const reader = response.body.getReader();
    const chunks = [];
    let held = 0;
    while (held < PROBE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      held += value.length;
    }
    await reader.cancel().catch(() => {});
    const head = Buffer.concat(chunks).subarray(0, PROBE_BYTES).toString("utf8");
    const minor = /["']?openapi["']?\s*:\s*["']?3\.([01])\b/.exec(head)?.[1];
    return minor === undefined ? "other" : `3.${minor}`;
  } catch { return "unreachable"; }
};
const versions = new Map();
const openApiVersion = async (address) => {
  if (!versions.has(address)) versions.set(address, specVersion(address));
  return versions.get(address);
};

const rank = { mcp: 0, openapi: 1, graphql: 2 };
const addressFor = async ([name, domain]) => {
  const surfaces = byDomain.get(domain) ?? byName.get(name.toLowerCase()) ?? [];
  const candidates = surfaces
    .filter((s) => typeof s.kind === "string" && Object.hasOwn(rank, s.kind) && usable(s.connectUrl) && s.auth?.kind !== "oauth")
    .sort((a, b) => rank[a.kind] - rank[b.kind]);
  for (const s of candidates) {
    if (s.kind !== "openapi") return [s.kind, s.connectUrl];
    const version = await openApiVersion(s.connectUrl);
    if (version === "3.0" || version === "3.1") return [`openapi-${version}`, s.connectUrl];
  }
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
