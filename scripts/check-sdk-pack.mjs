import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const packageRoot = join(root, "packages/connect-sdk");
const staging = mkdtempSync(join(tmpdir(), "enclavis-connect-sdk-pack-"));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

try {
  const output = execFileSync("pnpm", ["pack", "--pack-destination", staging], { cwd: packageRoot, encoding: "utf8" });
  const tarballName = output.trim().split("\n").at(-1);
  if (!tarballName?.endsWith(".tgz")) throw new Error("SDK pack did not return a tarball");
  const tarball = tarballName.startsWith("/") ? tarballName : join(packageRoot, tarballName);
  const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).trim().split("\n").sort();
  for (const required of ["package/dist/index.js", "package/dist/index.d.ts", "package/dist/conductor/index.js", "package/dist/contracts/index.js", "package/package.json"]) {
    if (!entries.includes(required)) throw new Error(`packed SDK is missing ${required}`);
  }
  if (entries.some((entry) => /(?:connect\.sqlite|connectd|apps\/daemon|packages\/connect\/src)/.test(entry))) throw new Error("packed SDK contains a product owner or daemon path");
  const rootSource = readFileSync(join(packageRoot, "dist/index.js"), "utf8") + readFileSync(join(packageRoot, "dist/client/index.js"), "utf8");
  for (const forbidden of ["node:child_process", "node:sqlite", "ENCLAVIS_CONNECT_DATA_DIR", "ENCLAVIS_CONNECT_SOCKET", "packages/connect/src"]) {
    if (rootSource.includes(forbidden)) throw new Error(`packed SDK root contains forbidden dependency ${forbidden}`);
  }
  console.log(JSON.stringify({ schema: "ConnectSdkPackInspectionV1", status: "pass", package: "@enclavis/connect-sdk", version: JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version, tarball_sha256: sha256(readFileSync(tarball)), entries: entries.length }));
} finally {
  rmSync(staging, { recursive: true, force: true });
}
