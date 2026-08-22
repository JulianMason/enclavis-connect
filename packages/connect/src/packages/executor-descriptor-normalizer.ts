import { createHash } from "node:crypto";
import type { ExecutorPackageDescriptorV1, PackageConnectionRecipeContributionV1, PackageManifestV1, ToolProtocolV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
export const executorDescriptorDigest = (descriptor: ExecutorPackageDescriptorV1): string => sha256(canonicalJson(descriptor) ?? "");
const protocol = (value: string): ToolProtocolV1 | undefined => value === "mcp" || value === "openapi" || value === "graphql" || value === "discovery" ? value : undefined;

/** Convert one generated, source-pinned Executor record into a closed inert Package. */
export const normalizeExecutorPackageDescriptor = (descriptor: ExecutorPackageDescriptorV1): PackageManifestV1 => {
  if (descriptor.schema !== "ExecutorPackageDescriptorV1" || !descriptor.source_repository.startsWith("https://") || !/^[0-9a-f]{7,64}$/.test(descriptor.source_commit) || !/^[0-9a-f]{64}$/.test(descriptor.source_license_digest) || descriptor.license !== "MIT") throw new Error("Executor Package descriptor pin is invalid");
  const record = descriptor.record;
  if (record.attribution.repository !== descriptor.source_repository || record.attribution.commit !== descriptor.source_commit || record.attribution.license_path !== "LICENSE" || record.attribution.evidence_ref !== `${descriptor.source_repository}/blob/${descriptor.source_commit}/${record.source_locator}` || record.disposition === "unsupported_with_gap" || record.source === undefined || !record.source.startsWith("https://")) throw new Error("Executor Package descriptor is not installable");
  const selectedProtocol = protocol(record.protocol);
  if (selectedProtocol === undefined || record.capability_id.length === 0 || record.preset_id.length === 0 || record.name.length === 0) throw new Error("Executor Package descriptor shape is invalid");
  const contribution: PackageConnectionRecipeContributionV1 = { kind: "connection_recipe", contributionId: `connection-recipe-${record.preset_id}`, label: record.name, protocol: selectedProtocol, source: record.source };
  const source = { kind: "generated_descriptor" as const, capabilityId: record.capability_id, rootPath: "", locator: `executor://${descriptor.source_commit}/${record.capability_id}`, descriptorDigest: executorDescriptorDigest(descriptor), descriptor };
  const unsigned = { schema: "PackageManifestV1" as const, packageId: `executor.${record.preset_id}`, revision: 1, label: record.name, source, license: descriptor.license, rootSha256: "", contributions: [contribution] as const };
  return Object.freeze({ ...unsigned, rootSha256: sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") });
};
