import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifiedPinnedSources } from "./public-source-lib.mjs";

const root = new URL("..", import.meta.url).pathname;
const output = {
  schema: "SourceProvenanceV1",
  generated_at: "2026-08-14",
  sources: verifiedPinnedSources().map(({ checkout: _checkout, ...source }) => source),
};
writeFileSync(join(root, "docs/source/provenance.json"), `${JSON.stringify(output, null, 2)}\n`);
const notices = [
  "Enclavis Connect source and original implementation: MIT (Julian Mason, 2026).",
  "",
  "Reference and conformance sources reviewed; no source code is copied or bundled in C0:",
  ...output.sources.map((source) => `- ${source.name}: ${source.license}; ${source.repository}; commit ${source.commit}${source.source_subdirectory ? `; source ${source.source_subdirectory}` : ""}; ${source.license_path} sha256=${source.license_digest}.`),
  "",
  "Apache-2.0 sources remain metadata/conformance references in C0 and are not included as dependencies.",
  "",
].join("\n");
writeFileSync(join(root, "THIRD_PARTY_NOTICES"), notices);
