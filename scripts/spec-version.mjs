/* Which OpenAPI version a spec declares, read the way the daemon reads it
   (packages/connect/src/internal/protocols/openapi.ts): the document is
   parsed as JSON, then as YAML, and only the root `openapi` value counts. A
   version that is not a string starting "3.0." or "3.1.", or a document that
   does not parse, declares none, so the row carries no address. */
import { createRequire } from "node:module";

const { load } = createRequire(new URL("../packages/connect/package.json", import.meta.url))("js-yaml");

const record = (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
const parse = (text) => {
  try { return record(JSON.parse(text)); } catch {}
  try { return record(load(text)); } catch { return undefined; }
};

/** "3.0", "3.1", or undefined. */
export const openApiVersion = (text) => {
  const version = parse(text)?.openapi;
  if (typeof version !== "string") return undefined;
  return version.startsWith("3.0.") ? "3.0" : version.startsWith("3.1.") ? "3.1" : undefined;
};
