import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import type { PackageFileV1, PackageManifestV1, PackageSkillContributionV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";

const maximumFiles = 256;
const maximumFileBytes = 2 * 1024 * 1024;
const maximumTotalBytes = 16 * 1024 * 1024;
const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

const safeRelativePath = (root: string, file: string): string => {
  const path = relative(root, file).split(sep).join("/");
  if (path.length === 0 || path.startsWith("../") || path === ".." || path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("package contains a path outside its root");
  return path;
};

const filesUnder = (current: string, files: string[]): void => {
  const stat = lstatSync(current);
  if (stat.isSymbolicLink()) throw new Error("package symlinks are not supported");
  if (stat.isDirectory()) {
    for (const child of readdirSync(current, { withFileTypes: true })) filesUnder(join(current, child.name), files);
    return;
  }
  if (!stat.isFile()) throw new Error("package contains a non-file entry");
  files.push(current);
  if (files.length > maximumFiles) throw new Error("package contains too many files");
};

/** Normalizes one Agent Skills directory into the same immutable Package shape used by all imports. */
export const normalizeSkillDirectory = (input: {
  readonly rootPath: string;
  readonly locator: string;
  readonly packageId?: string;
  readonly label?: string;
  readonly license?: string;
}): PackageManifestV1 => {
  const root = input.rootPath;
  const all: string[] = [];
  filesUnder(root, all);
  const entries: PackageFileV1[] = [];
  let total = 0;
  for (const file of all.sort()) {
    const bytes = readFileSync(file);
    if (bytes.byteLength > maximumFileBytes) throw new Error(`package file is too large: ${safeRelativePath(root, file)}`);
    total += bytes.byteLength;
    if (total > maximumTotalBytes) throw new Error("package contents exceed the size limit");
    const mode = lstatSync(file).mode;
    entries.push({ path: safeRelativePath(root, file), sha256: sha256(bytes), size: bytes.byteLength, executable: (mode & 0o111) !== 0 });
  }
  const skill = entries.find((entry) => entry.path === "SKILL.md");
  if (skill === undefined) throw new Error("an Agent Skill Package requires a root SKILL.md");
  const skillText = readFileSync(join(root, "SKILL.md"), "utf8");
  const name = basename(root).slice(0, 128) || "skill";
  const contribution: PackageSkillContributionV1 = {
    kind: "skill",
    contributionId: "skill-" + name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-|-$/g, ""),
    name,
    description: skillText.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim().slice(0, 2048) ?? name,
    files: entries,
  };
  const packageId = input.packageId ?? `skill.${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
  // SAFETY: `contribution` is constructed immediately above from the bounded,
  // validated file list, and the literal discriminants are fixed by this
  // normalizer; the assertion cannot introduce an external value.
  const unsigned = { schema: "PackageManifestV1" as const, packageId, revision: 1, label: input.label ?? name, source: { kind: "local_directory" as const, rootPath: root, locator: input.locator }, license: input.license ?? "unknown", rootSha256: "", contributions: [contribution] as readonly PackageSkillContributionV1[] };
  const rootSha256 = sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "");
  return Object.freeze({ ...unsigned, rootSha256 });
};
