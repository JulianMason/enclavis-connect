import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const cacheRoot = process.env.PUBLIC_SOURCE_CACHE ?? join(root, ".cache/public-sources");
const slug = (name) => name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
const runGit = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const licenseCandidates = ["LICENSE", "LICENSE.md", "LICENCE", "COPYING"];
const normalizeRepository = (value) => value.replace(/\/$/, "").replace(/\.git$/, "");

const checkoutFor = (source) => {
  if (source.name === "Executor" && process.env.EXECUTOR_SOURCE_DIR) return process.env.EXECUTOR_SOURCE_DIR;
  return join(cacheRoot, slug(source.name));
};

const ensureCheckout = (source) => {
  const checkout = checkoutFor(source);
  mkdirSync(cacheRoot, { recursive: true });
  if (!existsSync(join(checkout, ".git"))) {
    if (source.name === "Executor" && process.env.EXECUTOR_SOURCE_DIR) throw new Error(`Executor source directory is not a git checkout: ${checkout}`);
    execFileSync("git", ["clone", "--filter=blob:none", source.repository, checkout], { stdio: "inherit" });
  }
  let origin;
  try { origin = runGit(["config", "--get", "remote.origin.url"], checkout); } catch { throw new Error(`${source.name}: existing checkout has no origin remote: ${checkout}`); }
  if (normalizeRepository(origin) !== normalizeRepository(source.repository)) {
    throw new Error(`${source.name}: refusing checkout with origin ${origin}; expected ${source.repository}`);
  }
  if (runGit(["status", "--porcelain"], checkout) !== "") {
    throw new Error(`${source.name}: refusing dirty pinned checkout: ${checkout}`);
  }
  const actual = runGit(["rev-parse", "HEAD"], checkout);
  if (actual !== source.commit) {
    execFileSync("git", ["fetch", "--depth=1", "origin", source.commit], { cwd: checkout, stdio: "inherit" });
    runGit(["checkout", "--detach", source.commit], checkout);
  }
  const verified = runGit(["rev-parse", "HEAD"], checkout);
  if (verified !== source.commit) throw new Error(`${source.name}: expected commit ${source.commit}, got ${verified}`);
  if (source.source_subdirectory) {
    const subdirectory = join(checkout, source.source_subdirectory);
    if (!existsSync(subdirectory) || !statSync(subdirectory).isDirectory()) {
      throw new Error(`${source.name}: source_subdirectory does not exist at ${source.commit}: ${source.source_subdirectory}`);
    }
  }
  const licenseRelative = licenseCandidates.find((candidate) => existsSync(join(checkout, candidate)));
  if (!licenseRelative) throw new Error(`${source.name}: no public LICENSE/LICENCE/COPYING file at ${source.commit}`);
  const licensePath = join(checkout, licenseRelative);
  const licenseDigest = createHash("sha256").update(readFileSync(licensePath)).digest("hex");
  return { ...source, checkout, license_path: licenseRelative, license_digest: licenseDigest };
};

export const verifiedPinnedSources = () => {
  const pins = JSON.parse(readFileSync(join(root, "sources/upstream-pins.json"), "utf8"));
  return pins.sources.map(ensureCheckout);
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const sources = verifiedPinnedSources();
  process.stdout.write(`${JSON.stringify(sources, null, 2)}\n`);
}
