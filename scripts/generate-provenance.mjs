import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const pins = JSON.parse(readFileSync(join(root, "sources/upstream-pins.json"), "utf8"));
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const output = {
  schema: "SourceProvenanceV1",
  generated_at: "2026-08-14",
  sources: pins.sources.map((source) => ({ ...source, license_digest: digest({ license: source.license, repository: source.repository }) })),
};
writeFileSync(join(root, "docs/source/provenance.json"), `${JSON.stringify(output, null, 2)}\n`);
const notices = [
  "Enclavis Connect source and original implementation: MIT (Julian Mason, 2026).",
  "",
  "Reference and conformance sources reviewed; no source code is copied or bundled in C0:",
  ...pins.sources.map((source) => `- ${source.name}: ${source.license}; ${source.repository}; commit ${source.commit}.`),
  "",
  "Apache-2.0 sources remain metadata/conformance references in C0 and are not included as dependencies.",
  "",
].join("\n");
writeFileSync(join(root, "THIRD_PARTY_NOTICES"), notices);
