import { createHash } from "node:crypto";
import directoryJson from "../../../../fixtures/executor/ExecutorPresetDirectoryV1.json" with { type: "json" };
import type { ExecutorPackageDescriptorV1 } from "../contracts/types.js";

// SAFETY: the imported generated artifact is checked against its committed
// directory digest before any record can be resolved.
const directory = directoryJson as { readonly source_repository: string; readonly source_commit: string; readonly source_license_digest: string; readonly directory_digest: string; readonly records: readonly ExecutorPackageDescriptorV1["record"][] };
const { directory_digest: directoryDigest, ...directoryBase } = directory;
// SAFETY: this is the generated fixture shape checked into the repository;
// the digest check immediately below proves its bytes are the pinned artifact.
if (createHash("sha256").update(JSON.stringify(directoryBase)).digest("hex") !== directoryDigest) throw new Error("pinned Executor directory digest is invalid");

/** Resolve only records from the generated, pinned directory shipped with Connect. */
export const resolveExecutorDescriptor = (capabilityId: string): ExecutorPackageDescriptorV1 => {
  const record = directory.records.find((candidate) => candidate.capability_id === capabilityId);
  if (record === undefined) throw new Error("Executor capability is not in the pinned directory");
  return { schema: "ExecutorPackageDescriptorV1", source_repository: directory.source_repository, source_commit: directory.source_commit, source_license_digest: directory.source_license_digest, license: "MIT", record };
};
