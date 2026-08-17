import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const builtDaemon = join(root, "apps/daemon/dist/main.js");
let daemon: string;
let daemonRoot: string;
const ownershipMarker = "Enclavis Connect owned data directory v1\n";
const refusal = "refusing unowned non-empty Connect data directory";

type LifecycleResult = { code: number; stderr: string };

const runInstall = (data: string, suffix: string): Promise<LifecycleResult> => new Promise((resolve, reject) => {
  const home = join(data, "home");
  const child = spawn(process.execPath, [daemon, "lifecycle", "install"], {
    cwd: root,
    env: {
      ...process.env,
      HOME: home,
      ENCLAVIS_CONNECT_DATA_DIR: data,
      ENCLAVIS_CONNECT_SOCKET: join(data, "connectd.sock"),
      ENCLAVIS_CONNECT_LAUNCH_LABEL: `com.enclavis.connect.test.guard-${suffix}`,
      ENCLAVIS_CONNECT_SIDECAR: join(data, "missing-sidecar"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
  child.on("error", reject);
  child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
});

const withDataDirectory = async (test: (data: string) => Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "enclavis-connect-lifecycle-ownership-"));
  const data = join(root, "data");
  mkdirSync(data, { recursive: true });
  try { await test(data); } finally { rmSync(root, { recursive: true, force: true }); }
};

describe("lifecycle data-directory ownership", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [join(root, "scripts/build-daemon.mjs")], { cwd: root, stdio: "pipe" });
    daemonRoot = mkdtempSync(join(tmpdir(), "enclavis-connect-lifecycle-daemon-"));
    daemon = join(daemonRoot, "main.mjs");
    copyFileSync(builtDaemon, daemon);
  });
  afterAll(() => { rmSync(daemonRoot, { recursive: true, force: true }); });

  it("accepts an in-flight ownership claim and completes the marker claim", async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".connect-owner.tmp-99999"), ownershipMarker, { mode: 0o600 });
      const result = await runInstall(data, "w1");
      expect(result.stderr).not.toContain(refusal);
      expect(result.stderr).toContain("packaged connectd sidecar is missing");
      expect(readFileSync(join(data, ".connect-owner"), "utf8")).toBe(ownershipMarker);
    });
  });

  it("accepts a directory containing only Connect-owned ownership artifacts", async () => {
    await withDataDirectory(async (data) => {
      const ownedArtifacts = [
        ".connect-owner",
        ".connect-owner.tmp-99999",
        "connectd-lifecycle.sqlite",
        "connectd-lifecycle.sqlite-wal",
        "connectd-lifecycle.sqlite-shm",
        "connectd-lifecycle.sqlite-journal",
      ];
      for (const name of ownedArtifacts) writeFileSync(join(data, name), name === ".connect-owner" || name.startsWith(".connect-owner.tmp-") ? ownershipMarker : "", { mode: 0o600 });
      const result = await runInstall(data, "w4");
      expect(result.stderr).not.toContain(refusal);
      expect(result.stderr).toContain("packaged connectd sidecar is missing");
      expect(readFileSync(join(data, ".connect-owner"), "utf8")).toBe(ownershipMarker);
    });
  });

  it("accepts a directory containing only Finder metadata and completes the marker claim", async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".DS_Store"), "Finder metadata\n", { mode: 0o600 });
      const result = await runInstall(data, "ds-store-only");
      expect(result.stderr).not.toContain(refusal);
      expect(result.stderr).toContain("packaged connectd sidecar is missing");
      expect(readFileSync(join(data, ".connect-owner"), "utf8")).toBe(ownershipMarker);
    });
  });

  it("still refuses foreign content when Finder metadata is also present", async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".DS_Store"), "Finder metadata\n", { mode: 0o600 });
      writeFileSync(join(data, "operator-sentinel.txt"), "foreign content\n");
      const result = await runInstall(data, "ds-store-foreign");
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`${refusal}: ${data}`);
      expect(existsSync(join(data, ".connect-owner"))).toBe(false);
    });
  });

  it("still refuses genuinely foreign sequential content", async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, "operator-sentinel.txt"), "foreign content\n");
      const result = await runInstall(data, "foreign-sequential");
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`${refusal}: ${data}`);
      expect(existsSync(join(data, ".connect-owner"))).toBe(false);
    });
  });

  it("still refuses foreign content during a concurrent ownership claim", async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, "operator-sentinel.txt"), "foreign content\n");
      writeFileSync(join(data, ".connect-owner.tmp-99999"), ownershipMarker, { mode: 0o600 });
      const results = await Promise.all([runInstall(data, "foreign-concurrent-a"), runInstall(data, "foreign-concurrent-b")]);
      for (const result of results) {
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain(`${refusal}: ${data}`);
      }
      expect(existsSync(join(data, ".connect-owner"))).toBe(false);
    });
  });
});
