import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connectProductControlCompatibilityV1 } from "../packages/connect-sdk/dist/client/index.js";
import { remoteAuthorityContractDigestV1 } from "../packages/connect-sdk/dist/contracts/remote-authority.js";
import { canonicalJson } from "../packages/connect/src/internal/canonical-json.ts";
import { assertCleanTrackedTree } from "./release-source.mjs";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.mjs";

/**
 * Signs the EnclavisConnectReleaseStatementV1 that Enclavis admits before it serves the remote authority.
 * Usage: ENCLAVIS_CONNECT_RELEASE_SIGNING_KEY=<path to the ed25519 key file> [ENCLAVIS_CONNECT_RELEASE_KEY_ID=<key id>] node scripts/release-statement.mjs <output.json>
 * The key id defaults to enclavis-connect-release-3, the key Enclavis trusts now.
 */
const root = new URL("..", import.meta.url).pathname;
const keyId = process.env.ENCLAVIS_CONNECT_RELEASE_KEY_ID || "enclavis-connect-release-3";
const authorityId = "enclavis";
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const read = (path) => readFileSync(join(root, path));
const readJson = (path) => parseJsonWithoutDuplicateKeys(read(path).toString("utf8"), path);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const output = process.argv[2];
const keyPath = process.env.ENCLAVIS_CONNECT_RELEASE_SIGNING_KEY;
assert(output, "usage: release-statement.mjs <output.json>");
assert(keyPath, "ENCLAVIS_CONNECT_RELEASE_SIGNING_KEY must name the release signing key");
assertCleanTrackedTree(root, "before release statement");

// The handshake sends this release id; the release has no separate version string.
const releaseId = connectProductControlCompatibilityV1.releaseId;
const matrixPath = "docs/release/compatibility-matrix.json";
const matrix = readJson(matrixPath);
assert(matrix.schema === "ConnectReleaseCompatibilityMatrixV1" && matrix.release_line === releaseId, `${matrixPath} does not describe ${releaseId}`);
// The language-neutral frame schema Enclavis consumes is the protocol conformance surface and owns the request kinds.
const protocolPath = "docs/contracts/enclavis-remote-authority-v1.schema.json";
const requestKinds = readJson(protocolPath).$defs.clientEnvelope.properties.kind.enum;
const directory = requestKinds.map((requestKind) => ({ address: `${authorityId}/${requestKind}`, requestKind }));
const licence = /^(\S+) License$/.exec(read("LICENSE").toString("utf8").split("\n", 1)[0])?.[1];
assert(licence !== undefined && licence === readJson("package.json").license, "LICENSE does not name the workspace licence");

const statement = {
  schema: "EnclavisConnectReleaseStatementV1",
  purpose: "public_release",
  releaseId,
  releaseVersion: releaseId,
  licence,
  source: {
    repository: readJson("packages/connect/package.json").repository.url,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  },
  remoteContractDigest: remoteAuthorityContractDigestV1,
  compatibilityMatrixDigest: sha256(read(matrixPath)),
  protocolConformanceDigest: sha256(read(protocolPath)),
  directoryDigest: sha256(canonicalJson(directory)),
  directory,
};
const key = createPrivateKey(readFileSync(keyPath));
assert(key.asymmetricKeyType === "ed25519", "the release signing key must be Ed25519");
// canonicalJson sorts keys by UTF-16 unit and spells strings as JSON.stringify: RFC 8785 for this number-free statement.
const value = sign(null, Buffer.from(canonicalJson(statement), "utf8"), key).toString("base64");
writeFileSync(resolve(output), `${JSON.stringify({ statement, signature: { keyId, algorithm: "Ed25519", value } }, null, 2)}\n`);
process.stdout.write(`${releaseId} ${statement.source.commit} ${directory.length} kinds -> ${resolve(output)}\n`);
