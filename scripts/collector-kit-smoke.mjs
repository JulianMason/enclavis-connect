#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const archive = join(root, "artifacts/collector-kit.tar.gz");
const inventory = join(root, "artifacts/release-inventory.json");
if (!existsSync(archive) || !existsSync(inventory)) throw new Error("collector-kit smoke requires an exported archive and release inventory");
const temp = mkdtempSync(join(tmpdir(), "enclavis-collector-kit-smoke-"));
const run = (...args) => execFileSync(args[0], args.slice(1), { cwd: temp, stdio: "pipe" });
const mustFail = (...args) => { try { run(...args); throw new Error(`expected failure: ${args.join(" ")}`); } catch (error) { if (error instanceof Error && error.message.startsWith("expected failure")) throw error; } };
try {
  const kit = join(temp, "kit"); const artifacts = join(temp, "artifacts"); mkdirSync(artifacts, { recursive: true }); cpSync(archive, join(temp, "collector-kit.tar.gz")); cpSync(inventory, join(artifacts, "release-inventory.json"));
  const release = JSON.parse(readFileSync(inventory, "utf8")); for (const artifact of release.artifacts) { const source = join(root, artifact.relative_path); const destination = join(temp, artifact.relative_path); mkdirSync(join(destination, ".."), { recursive: true }); cpSync(source, destination); }
  execFileSync("mkdir", ["-p", kit], { cwd: temp }); run("tar", "-xzf", join(temp, "collector-kit.tar.gz"), "-C", kit);
  const bundle = join(kit, "live-proof-c0.bundle.mjs"); const verifyArgs = ["verify-kit", kit, "cli", temp, join(artifacts, "release-inventory.json")]; run(process.execPath, bundle, ...verifyArgs);
  const tampered = join(kit, "live-proof-c0.bundle.mjs"); writeFileSync(tampered, `${readFileSync(tampered, "utf8")}\n`); mustFail(process.execPath, bundle, ...verifyArgs);
  const wrongInventory = join(temp, "wrong-inventory.json"); const changed = { ...release, artifacts: release.artifacts.map((entry) => ({ ...entry, sha256: "0".repeat(64) })) }; writeFileSync(wrongInventory, `${JSON.stringify(changed, null, 2)}\n`); mustFail(process.execPath, bundle, "verify-kit", kit, "cli", temp, wrongInventory);
  rmSync(tampered); mustFail(process.execPath, bundle, ...verifyArgs);
  console.log(JSON.stringify({ status: "collector-kit-portability-tamper-smoke-pass" }));
} finally { rmSync(temp, { recursive: true, force: true }); }
