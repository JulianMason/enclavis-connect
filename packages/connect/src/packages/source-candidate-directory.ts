import { createHash } from "node:crypto";
import candidateJson from "../../../../fixtures/executor/PackageSourceCandidateManifestV1.json" with { type: "json" };
import composioJson from "../../../../fixtures/composio/PackageSourceCandidateManifestV1.json" with { type: "json" };
import type { PackageSourceCandidateDescriptorV1 } from "../contracts/types.js";
import type { PackageSourceSearchResultV1, PackageSourceSearchV1 } from "./index.js";

// SAFETY: the generator validates this exact manifest schema and its directory digest before this module is built into the package.
type Directory = { readonly schema: "PackageSourceCandidateManifestV1"; readonly source_repository: string; readonly source_commit: string; readonly source_license_digest: string; readonly directory_digest: string; readonly records: readonly PackageSourceCandidateDescriptorV1["record"][] };
const directories: readonly Directory[] = [candidateJson as Directory, composioJson as Directory];
for (const directory of directories) { const { directory_digest: directoryDigest, ...directoryBase } = directory; if (createHash("sha256").update(JSON.stringify(directoryBase)).digest("hex") !== directoryDigest) throw new Error("pinned Package source candidate digest is invalid"); }

/** Resolve only records from the generated, pinned candidate manifest shipped with Connect. */
export const resolvePackageSourceCandidate = (capabilityId: string): PackageSourceCandidateDescriptorV1 => {
  const directory = directories.find((candidate) => candidate.records.some((record) => record.capability_id === capabilityId));
  const record = directory?.records.find((candidate) => candidate.capability_id === capabilityId);
  if (directory === undefined || record === undefined) throw new Error("Package source candidate is not in the pinned manifest");
  return { schema: "PackageSourceCandidateDescriptorV1", source_repository: directory.source_repository, source_commit: directory.source_commit, source_license_digest: directory.source_license_digest, license: "MIT", record };
};

export const searchPackageSourceCandidates = (query: PackageSourceSearchV1): PackageSourceSearchResultV1 => {
  const needle = query.query.toLowerCase();
  const matches = directories.flatMap((directory) => directory.records.map((record) => ({ directory, record }))).filter(({ record: item }) => needle.length === 0 || `${item.name} ${item.summary} ${item.category} ${item.preset_id}`.toLowerCase().includes(needle));
  const results = matches.slice(query.offset, query.offset + query.limit).map(({ directory, record: item }) => ({
    id: item.capability_id,
    name: item.name,
    description: item.summary,
    status: item.status,
    ...(item.reason === undefined ? {} : { reason: item.reason }),
    ...(item.status === "unsupported" || item.source === undefined ? {} : { install: { source: { kind: "generated_descriptor" as const, capabilityId: item.capability_id }, label: item.name, license: "MIT" } }),
    attribution: { repository: item.attribution.repository, commit: item.attribution.commit, licensePath: item.attribution.license_path, licenseDigest: directory.source_license_digest, evidenceRef: item.attribution.evidence_ref, sourceLocator: item.source_locator, sourceDigest: item.source_digest },
  }));
  return { schema: "PackageSourceSearchResultV1", source: "executor", results, total: matches.length, sourceRevision: directories.map((directory) => `${directory.source_commit}:${directory.directory_digest}`).join("+") };
};
