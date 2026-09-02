import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parsePresetDirectoryRecords } from "./executor-manifest-parser.mjs";
import { verifiedPinnedSources } from "./public-source-lib.mjs";

const root = new URL("..", import.meta.url).pathname;
const executor = verifiedPinnedSources().find((source) => source.name === "Executor");
if (executor === undefined) throw new Error("Executor public source is not configured");

const records = parsePresetDirectoryRecords(executor.checkout).map((record) => ({
  ...record,
  attribution: {
    repository: executor.repository,
    commit: executor.commit,
    license_path: executor.license_path,
    evidence_ref: `https://github.com/UsefulSoftwareCo/executor/blob/${executor.commit}/${record.source_locator}`,
  },
}));

const counts = Object.fromEntries(["openapi", "graphql", "mcp", "google_discovery", "microsoft_graph"].map((category) => [category, records.filter((record) => record.category === category).length]));
const expected = { openapi: 19, graphql: 5, mcp: 14, google_discovery: 21, microsoft_graph: 27 };
if (JSON.stringify(counts) !== JSON.stringify(expected)) throw new Error(`unexpected preset directory shape: ${JSON.stringify(counts)}`);

const base = {
  schema: "PackageSourceCandidateManifestV1",
  source_repository: executor.repository,
  source_commit: executor.commit,
  source_license_path: executor.license_path,
  source_license_digest: executor.license_digest,
  records,
};
const directory = { ...base, directory_digest: createHash("sha256").update(JSON.stringify(base)).digest("hex") };
const json = `${JSON.stringify(directory)}\n`;
for (const path of ["fixtures/executor/PackageSourceCandidateManifestV1.json", "docs/source/package-source-candidate-manifest.json"]) writeFileSync(join(root, path), json);

console.log(`generated ${records.length} attributed Executor preset directory records from ${executor.commit}`);
