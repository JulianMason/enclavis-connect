import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { decodeExecutableIntegrationManifest } from "../contracts/codec.js";
import type { ExecutableIntegrationManifestV1, JsonV1 } from "../contracts/types.js";

/** The filesystem input accepted by the read-only prebuilt identity verifier. */
export type PrebuiltExecutableIntegrationIdentityInputV1 = string | { readonly admitted_bundle_directory: string };

/**
 * The exact identity of an admitted executable integration.
 *
 * All values are derived from bytes read below the admitted directory. The
 * verifier never starts a child process or evaluates any package code.
 */
export interface PrebuiltExecutableIntegrationIdentityV1 {
  readonly manifest: ExecutableIntegrationManifestV1;
  readonly manifestDigest: string;
  readonly admittedTreeDigest: string;
  readonly dependencyLockDigest: string;
  readonly sbomDigest: string;
  readonly contractDigest: string;
  readonly compatibilityDigest: string;
  readonly entryPoint: string;
  /** Digest of the required bundle.bin artifact, retained for package binding. */
  readonly bundleDigest: string;
}

interface JsonObject { readonly [key: string]: JsonV1 }
const isJsonObject = (value: JsonV1): value is JsonObject => value !== null && Object.prototype.toString.call(value) === "[object Object]";
const canonicalize = (value: JsonV1): JsonV1 => Array.isArray(value) ? value.map(canonicalize) : isJsonObject(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])])) : value;
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const hasExactOrderedPaths = (expected: readonly string[], actual: readonly string[]): boolean => expected.length === actual.length && expected.every((path, index) => path === actual[index]);
const canonicalAdmittedTreeDigest = (files: ExecutableIntegrationManifestV1["admitted_files"]): string => sha256(new TextEncoder().encode(JSON.stringify(canonicalize(files))));
const isDirectoryInput = (input: PrebuiltExecutableIntegrationIdentityInputV1): input is { readonly admitted_bundle_directory: string } => Object.prototype.toString.call(input) === "[object Object]";
const isWithinDirectory = (directory: string, candidate: string): boolean => {
  const remainder = relative(directory, candidate);
  return remainder === "" || (!remainder.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && remainder !== "..");
};
const containedPath = async (directory: string, path: string): Promise<string> => {
  const resolved = resolve(directory, path);
  if (!isWithinDirectory(directory, resolved)) throw new Error("prebuilt package path escapes admitted directory");
  const admitted = await realpath(resolved);
  if (!isWithinDirectory(directory, admitted)) throw new Error("prebuilt package path escapes admitted directory through a symlink");
  return admitted;
};
const admittedFile = async (directory: string, path: string): Promise<Uint8Array> => new Uint8Array(await readFile(await containedPath(directory, path)));
const admittedTreePaths = async (directory: string, relativeDirectory = ""): Promise<readonly string[]> => {
  const entries = await readdir(resolve(directory, relativeDirectory), { withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    const relativePath = relativeDirectory === "" ? entry.name : `${relativeDirectory}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...await admittedTreePaths(directory, relativePath));
    else if (entry.isFile()) paths.push(relativePath);
    else throw new Error("prebuilt admitted tree contains a non-file entry");
  }
  return paths.sort();
};
const filesMatchInventory = async (directory: string, manifest: ExecutableIntegrationManifestV1): Promise<boolean> => {
  const declaredPaths = manifest.admitted_files.map((file) => file.path);
  const actualPaths = (await admittedTreePaths(directory)).filter((path) => path !== "manifest.json");
  if (!hasExactOrderedPaths(declaredPaths, actualPaths)) return false;
  const actualDigests = await Promise.all(manifest.admitted_files.map(async (file) => sha256(await admittedFile(directory, file.path))));
  return manifest.admitted_files.every((file, index) => file.sha256 === actualDigests[index]);
};
const requiredArtifacts = ["bundle.bin", "tarball.bin", "sbom.bin", "contract.bin", "compatibility.bin"] as const;
const manifestRelationshipsMatch = (manifest: ExecutableIntegrationManifestV1, admittedTreeDigest: string, dependencyLockDigest: string, sbomDigest: string, contractDigest: string, compatibilityDigest: string): boolean =>
  manifest.package_revision_digest === admittedTreeDigest
  && manifest.dependency_lock_digest === dependencyLockDigest
  && manifest.sbom_digest === sbomDigest
  && manifest.contract_digest === contractDigest
  && manifest.compatibility_digest === compatibilityDigest;

/**
 * Verifies an existing admitted executable-integration directory without
 * launching or evaluating any child code.
 */
export const verifyPrebuiltExecutableIntegrationIdentity = async (input: PrebuiltExecutableIntegrationIdentityInputV1): Promise<PrebuiltExecutableIntegrationIdentityV1> => {
  const requestedDirectory = isDirectoryInput(input) ? input.admitted_bundle_directory : input;
  const directory = await realpath(requestedDirectory);
  const manifestBytes = await admittedFile(directory, "manifest.json");
  const manifest = decodeExecutableIntegrationManifest(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  const artifactBytes = await Promise.all(requiredArtifacts.map((artifact) => admittedFile(directory, artifact)));
  const [bundle, tarball, sbom, contract, compatibility] = artifactBytes;
  const bundleDigest = sha256(bundle);
  const dependencyLockDigest = sha256(tarball);
  const sbomDigest = sha256(sbom);
  const contractDigest = sha256(contract);
  const compatibilityDigest = sha256(compatibility);
  const entryPoint = await containedPath(directory, manifest.entry_point);
  const admittedTreeDigest = canonicalAdmittedTreeDigest(manifest.admitted_files);
  if (!manifestRelationshipsMatch(manifest, admittedTreeDigest, dependencyLockDigest, sbomDigest, contractDigest, compatibilityDigest) || !(await filesMatchInventory(directory, manifest))) {
    throw new Error("prebuilt identity does not match the admitted package");
  }
  return Object.freeze({ manifest, manifestDigest: sha256(manifestBytes), admittedTreeDigest, dependencyLockDigest, sbomDigest, contractDigest, compatibilityDigest, entryPoint, bundleDigest });
};

/** Alias named for callers that describe the input as an admitted directory. */
export const verifyAdmittedExecutableIntegrationIdentity = verifyPrebuiltExecutableIntegrationIdentity;
