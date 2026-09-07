import { createHash } from "node:crypto";
import candidateJson from "../../../../fixtures/executor/PackageSourceCandidateManifestV1.json" with { type: "json" };
import type { PackageSourceCandidateDescriptorV1 } from "../contracts/types.js";

// SAFETY: the generator validates this exact manifest schema and its directory digest before this module is built into the package.
const directory = candidateJson as { readonly schema: "PackageSourceCandidateManifestV1"; readonly source_repository: string; readonly source_commit: string; readonly source_license_digest: string; readonly directory_digest: string; readonly records: readonly PackageSourceCandidateDescriptorV1["record"][] };
const { directory_digest: directoryDigest, ...directoryBase } = directory;
if (createHash("sha256").update(JSON.stringify(directoryBase)).digest("hex") !== directoryDigest) throw new Error("pinned Package source candidate digest is invalid");

/** Resolve only records from the generated, pinned candidate manifest shipped with Connect. */
export const resolvePackageSourceCandidate = (capabilityId: string): PackageSourceCandidateDescriptorV1 => {
  const record = directory.records.find((candidate) => candidate.capability_id === capabilityId);
  if (record === undefined) throw new Error("Package source candidate is not in the pinned manifest");
  return { schema: "PackageSourceCandidateDescriptorV1", source_repository: directory.source_repository, source_commit: directory.source_commit, source_license_digest: directory.source_license_digest, license: "MIT", record };
};
