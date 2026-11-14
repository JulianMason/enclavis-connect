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
   runs the same rule again when a row is used. Specs are fetched through
   scripts/public-fetch.mjs, which also refuses a host that resolves to an
   address that is not public, and are not followed through redirects. A spec
   is parsed whole and only its root `openapi` value is read
   (scripts/spec-version.mjs). An OpenAPI row records its exact version, 3.0 or
   3.1, because the app maps only those two to an OpenAPI connection.

   The address is written bare. scripts/catalogue-words.mjs, run after this,
   adds the name the registry gives it.

   node scripts/catalogue-addresses.mjs [path to a saved api.json] */
import { readFile, writeFile } from "node:fs/promises";

import { catalogueAddress } from "../apps/web/src/data/catalogue-address.ts";
import { publicGet, readCapped } from "./public-fetch.mjs";
import { openApiVersion } from "./spec-version.mjs";

const vendorPath = new URL("../apps/web/vendor/integrations.js", import.meta.url);
const registryUrl = "https://integrations.sh/api.json";

const registry = process.argv[2]
  ? JSON.parse(await readFile(process.argv[2], "utf8"))
  : JSON.parse(await readCapped(await publicGet(registryUrl, { timeout: 30_000 }), 64 * 1024 * 1024));
const { SERVICES } = await import(`${vendorPath.href}?at=${Date.now()}`);

const usable = (address) => catalogueAddress(address) !== undefined;

const byDomain = new Map();
const byName = new Map();
for (const surface of registry.data) {
  byDomain.set(surface.domain, [...(byDomain.get(surface.domain) ?? []), surface]);
  const name = surface.name.toLowerCase();
  byName.set(name, [...(byName.get(name) ?? []), surface]);
}

/* The whole spec is read, up to the daemon's own limit, because a version
   is only known once the document parses. */
const SPEC_BYTES = 48 * 1024 * 1024;
const specVersion = async (address) => {
  try {
    const response = await publicGet(address, { headers: { accept: "application/json, application/yaml, text/yaml" }, timeout: 20_000 });
    if (response.statusCode !== 200) { response.destroy(); return "unreachable"; }
    return openApiVersion((await readCapped(response, SPEC_BYTES)).toString("utf8")) ?? "other";
  } catch { return "unreachable"; }
};
const versions = new Map();
const versionAt = async (address) => {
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
    const version = await versionAt(s.connectUrl);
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
