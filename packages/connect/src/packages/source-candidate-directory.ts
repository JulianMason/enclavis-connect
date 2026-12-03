import { createHash } from "node:crypto";
import candidateJson from "../../../../fixtures/executor/PackageSourceCandidateManifestV1.json" with { type: "json" };
import composioJson from "../../../../fixtures/composio/PackageSourceCandidateManifestV1.json" with { type: "json" };
import type { PackageSourceCandidateDescriptorV1 } from "../contracts/types.js";
import type { PackageSourceSearchResultV1, PackageSourceSearchV1 } from "./index.js";
import { catalogueFeed } from "./catalogue-feed.js";

// SAFETY: the generator validates this exact manifest schema and its directory digest before this module is built into the package.
type Directory = { readonly schema: "PackageSourceCandidateManifestV1"; readonly source_repository: string; readonly source_commit: string; readonly source_license_digest: string; readonly directory_digest: string; readonly records: readonly PackageSourceCandidateDescriptorV1["record"][] };
const bundled: readonly Directory[] = [candidateJson as Directory, composioJson as Directory];
for (const directory of bundled) { const { directory_digest: directoryDigest, ...directoryBase } = directory; if (createHash("sha256").update(JSON.stringify(directoryBase)).digest("hex") !== directoryDigest) throw new Error("pinned Package source candidate digest is invalid"); }

type Shelf = Omit<Directory, "schema" | "directory_digest">;
/**
 * The bundled manifests plus the signed feed. A feed entry replaces the bundled one with its id, and a revoked id is offered by neither.
 * ponytail: a feed entry is offered only from a repository a bundled manifest already pins, since only those carry a checked license digest.
 */
const directories = (): readonly Shelf[] => {
  const feed = catalogueFeed();
  if (feed === undefined) return bundled;
  const fresh = new Set(feed.entries.map((entry) => entry.capability_id));
  const shelves = new Map<string, Shelf & { records: PackageSourceCandidateDescriptorV1["record"][] }>();
  for (const entry of feed.entries) {
    const license = bundled.find((directory) => directory.source_repository === entry.attribution.repository)?.source_license_digest;
    if (license === undefined) continue;
    const key = `${entry.attribution.repository}@${entry.attribution.commit}`;
    const shelf = shelves.get(key) ?? { source_repository: entry.attribution.repository, source_commit: entry.attribution.commit, source_license_digest: license, records: [] };
    shelf.records.push(entry);
    shelves.set(key, shelf);
  }
  return [...shelves.values(), ...bundled.map((directory) => ({ ...directory, records: directory.records.filter((record) => !fresh.has(record.capability_id) && !feed.revoked.has(record.capability_id)) }))];
};

/** Resolve only records from the pinned candidate manifests shipped with Connect or the signed feed. */
export const resolvePackageSourceCandidate = (capabilityId: string): PackageSourceCandidateDescriptorV1 => {
  const directory = directories().find((candidate) => candidate.records.some((record) => record.capability_id === capabilityId));
  const record = directory?.records.find((candidate) => candidate.capability_id === capabilityId);
  if (directory === undefined || record === undefined) throw new Error("Package source candidate is not in the pinned manifest");
  return { schema: "PackageSourceCandidateDescriptorV1", source_repository: directory.source_repository, source_commit: directory.source_commit, source_license_digest: directory.source_license_digest, license: "MIT", record };
};

export const searchPackageSourceCandidates = (query: PackageSourceSearchV1): PackageSourceSearchResultV1 => {
  const needle = query.query.toLowerCase();
  const matches = directories().flatMap((directory) => directory.records.map((record) => ({ directory, record }))).filter(({ record: item }) => needle.length === 0 || `${item.name} ${item.summary} ${item.category} ${item.preset_id}`.toLowerCase().includes(needle));
  const results = matches.slice(query.offset, query.offset + query.limit).map(({ directory, record: item }) => ({
    id: item.capability_id,
    name: item.name,
    description: item.summary,
    status: item.status,
    ...(item.reason === undefined ? {} : { reason: item.reason }),
    ...(item.status === "unsupported" || item.source === undefined ? {} : { install: { source: { kind: "generated_descriptor" as const, capabilityId: item.capability_id }, label: item.name, license: "MIT" } }),
    attribution: { repository: item.attribution.repository, commit: item.attribution.commit, licensePath: item.attribution.license_path, licenseDigest: directory.source_license_digest, evidenceRef: item.attribution.evidence_ref, sourceLocator: item.source_locator, sourceDigest: item.source_digest },
  }));
  return { schema: "PackageSourceSearchResultV1", source: "executor", results, total: matches.length, sourceRevision: [...bundled.map((directory) => `${directory.source_commit}:${directory.directory_digest}`), ...[catalogueFeed()?.sequence].flatMap((sequence) => sequence === undefined ? [] : [`feed:${sequence}`])].join("+") };
};
