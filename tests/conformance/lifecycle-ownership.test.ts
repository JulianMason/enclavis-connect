import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { invokeMacosBrowserOpen, registrationDirectoryForHome, waitForBrowserTicketRedemption } from "../../apps/daemon/src/lifecycle.ts";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.ts";
import { latestSchemaVersion } from "../../packages/connect/src/internal/persistence/migrations.js";
import { isConnectOwnedDataPath } from "../../packages/connect/src/internal/lifecycle/data-directory.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
let daemon: string;
let daemonBuildRoot: string;
const ownershipMarker = "Enclavis Connect owned data directory v1\n";
const refusal = "refusing unowned non-empty Connect data directory";
const activeLifecycleLabels = new Map<string, Map<string, string>>();

type LifecycleResult = { code: number; stderr: string };

const runLifecycle = (data: string, args: readonly string[], suffix: string, sidecar = join(data, "missing-sidecar"), home = join(data, "home")): Promise<LifecycleResult> => new Promise((resolve, reject) => {
  if (args[0] === "install" && existsSync(sidecar)) {
    const labels = activeLifecycleLabels.get(data) ?? new Map<string, string>();
    labels.set(suffix, home);
    activeLifecycleLabels.set(data, labels);
  }
  const child = spawn(process.execPath, [daemon, "lifecycle", ...args], {
    cwd: root,
    env: {
      ...process.env,
      HOME: home,
      ENCLAVIS_CONNECT_DATA_DIR: data,
      ENCLAVIS_CONNECT_SOCKET: join(data, "connectd.sock"),
      ENCLAVIS_CONNECT_LAUNCH_LABEL: `com.enclavis.connect.test.guard-${suffix}`,
      ENCLAVIS_CONNECT_SIDECAR: sidecar,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
  child.on("error", reject);
  child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
});

const runInstall = (data: string, suffix: string, sidecar?: string, home?: string): Promise<LifecycleResult> => runLifecycle(data, ["install"], suffix, sidecar, home);

const snapshotDirectory = (directory: string): Record<string, string> => {
  const snapshot: Record<string, string> = {};
  const walk = (path: string, prefix: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child, relative);
      else snapshot[relative] = readFileSync(child).toString("base64");
    }
  };
  walk(directory, "");
  return snapshot;
};

const withDataDirectory = async (test: (data: string) => Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "ecl-own-"));
  const data = join(root, "data");
  mkdirSync(data, { recursive: true });
  let bodyError: unknown;
  try { await test(data); } catch (error) { bodyError = error; }
  let cleanupError: unknown;
  try {
    for (const [suffix, home] of activeLifecycleLabels.get(data) ?? []) {
      const removed = await runLifecycle(data, ["uninstall", "--remove"], suffix, join(data, "missing-sidecar"), home);
      if (removed.code !== 0) throw new Error(`structural lifecycle cleanup failed for ${suffix}: ${removed.stderr}`);
    }
  } catch (error) { cleanupError = error; }
  activeLifecycleLabels.delete(data);
  if (!cleanupError) rmSync(root, { recursive: true, force: true });
  if (cleanupError) throw new Error("test-created lifecycle registration was not removed through the product path", { cause: cleanupError });
  if (bodyError) throw bodyError;
};

// connectd lifecycle drives the launch agent and refuses on Linux and Windows, which use their own service.
const macOnly = it.skipIf(process.platform !== "darwin");
const macOnlyReason = " (macOS only: connectd lifecycle drives the launch agent; Linux uses the systemd user service and Windows the start at sign in)";

describe("lifecycle data-directory ownership", () => {
  beforeAll(() => {
    daemonBuildRoot = mkdtempSync(join(tmpdir(), "enclavis-connect-lifecycle-daemon-build-"));
    execFileSync(process.execPath, [join(root, "scripts/build-daemon.mjs")], {
      cwd: root,
      env: { ...process.env, ENCLAVIS_CONNECT_DAEMON_OUTDIR: daemonBuildRoot },
      stdio: "pipe",
    });
    daemon = join(daemonBuildRoot, "main.js");
  });
  afterAll(() => { rmSync(daemonBuildRoot, { recursive: true, force: true }); });

  it("fails when /usr/bin/open exits nonzero", async () => {
    await expect(invokeMacosBrowserOpen("http://127.0.0.1:1/#ticket=<redacted>", "/usr/bin/false")).rejects.toThrow("Connect browser open failed: /usr/bin/open did not hand off the capability URL");
  });

  it.skipIf(process.platform === "win32")("fails after a successful opener with no capability redemption (macOS /usr/bin/open, so not on Windows)", async () => {
    await invokeMacosBrowserOpen("http://127.0.0.1:1/#ticket=<redacted>", "/usr/bin/true");
    await expect(waitForBrowserTicketRedemption("a".repeat(64), "/tmp/no-connectd-receipt-socket", async () => ({ schema: "BrowserReceiptStatusV1", ticket_sha256: "a".repeat(64), state: "pending", session_issued: false }), 10)).rejects.toThrow("Connect browser open failed: capability ticket was not redeemed within 15000ms");
  });

  macOnly(`accepts an in-flight ownership claim and completes the marker claim${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".connect-owner.tmp-99999"), ownershipMarker, { mode: 0o600 });
      const result = await runInstall(data, "w1");
      expect(result.stderr).not.toContain(refusal);
      expect(result.stderr).toContain("packaged connectd sidecar is missing");
      expect(readFileSync(join(data, ".connect-owner"), "utf8")).toBe(ownershipMarker);
    });
  });

  macOnly(`accepts a directory containing only Connect-owned ownership artifacts${macOnlyReason}`, async () => {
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

  macOnly(`accepts a directory containing only Finder metadata and completes the marker claim${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".DS_Store"), "Finder metadata\n", { mode: 0o600 });
      const result = await runInstall(data, "ds-store-only");
      expect(result.stderr).not.toContain(refusal);
      expect(result.stderr).toContain("packaged connectd sidecar is missing");
      expect(readFileSync(join(data, ".connect-owner"), "utf8")).toBe(ownershipMarker);
    });
  });

  macOnly(`still refuses foreign content when Finder metadata is also present${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".DS_Store"), "Finder metadata\n", { mode: 0o600 });
      writeFileSync(join(data, "operator-sentinel.txt"), "foreign content\n");
      const result = await runInstall(data, "ds-store-foreign");
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`${refusal}: ${data}`);
      expect(existsSync(join(data, ".connect-owner"))).toBe(false);
    });
  });

  macOnly(`still refuses genuinely foreign sequential content${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, "operator-sentinel.txt"), "foreign content\n");
      const result = await runInstall(data, "foreign-sequential");
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`${refusal}: ${data}`);
      expect(existsSync(join(data, ".connect-owner"))).toBe(false);
    });
  });

  macOnly(`deregisters owned registration files before refusing foreign removal${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      const suffix = "deregister-before-refuse";
      const home = join(data, "home");
      const registrations = registrationDirectoryForHome(home);
      mkdirSync(registrations, { recursive: true });
      const canonical = join(registrations, `com.enclavis.connect.test.guard-${suffix}.plist`);
      const temporary = `${canonical}.tmp-12345`;
      writeFileSync(canonical, `<key>Label</key><string>com.enclavis.connect.test.guard-${suffix}</string><key>ENCLAVIS_CONNECT_DATA_DIR</key><string>${data}</string><key>ENCLAVIS_CONNECT_SOCKET</key><string>${join(data, "connectd.sock")}</string>\n`);
      writeFileSync(temporary, "temporary owned registration\n");
      writeFileSync(join(data, "foreign-sentinel.txt"), "foreign bytes must remain\n");
      const before = snapshotDirectory(data);
      const result = await runLifecycle(data, ["uninstall", "--remove"], suffix, join(data, "missing-sidecar"), home);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("state removal refused");
      expect(readFileSync(join(data, "foreign-sentinel.txt"), "utf8")).toBe("foreign bytes must remain\n");
      expect(existsSync(canonical)).toBe(false);
      expect(existsSync(temporary)).toBe(false);
      expect(snapshotDirectory(data)).toEqual({ "foreign-sentinel.txt": before["foreign-sentinel.txt"] });
    });
  });

  macOnly(`still refuses foreign content during a concurrent ownership claim${macOnlyReason}`, async () => {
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

  it("keeps the writer output inventory inside the shared ownership policy", () => {
    const lifecycleSource = readFileSync(join(root, "apps/daemon/src/lifecycle.ts"), "utf8");
    const runtimeFilesSource = readFileSync(join(root, "apps/daemon/src/runtime-files.ts"), "utf8");
    const policySource = readFileSync(join(root, "packages/connect/src", "internal", "lifecycle", "data-directory.ts"), "utf8");
    expect(runtimeFilesSource).toContain("`${destination}.tmp-${process.pid}`");
    expect(lifecycleSource).toContain("const writeValidatedPlist = (path: string, content: string): Promise<void> => replaceFile(path,");
    expect(policySource).toContain('value === "runtime" || value.startsWith(`runtime${sep}`)');
    expect(policySource).toContain('value === "artifacts" || value.startsWith(`artifacts${sep}`)');
    expect(policySource).toContain('value === "agents" || value.startsWith(`agents${sep}`)');
    expect(policySource).toContain("ownershipClaimPattern");
    expect(policySource).toContain("listExistingConnectOwnedDataPaths");
    const data = join(tmpdir(), "connect-data");
    expect(isConnectOwnedDataPath(join(data, "agents"), data)).toBe(true);
    expect(isConnectOwnedDataPath(join(data, "agents", "acquired-agent", "state.json"), data)).toBe(true);
  });

  macOnly(`discovers every path produced by an install through the shared policy${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      const sidecar = join(data, "..", "packaged-sidecar");
      // launchd runs this stand-in for the packaged sidecar, so install can wait for a real socket.
      writeFileSync(sidecar, `#!/bin/sh\nexec "${process.execPath}" "${daemon}"\n`, { mode: 0o700 });
      // Install copies the Conductor runtime that ships beside the sidecar.
      const conductor = "module.exports = {};\n";
      writeFileSync(join(data, "..", "conductor-runtime.cjs"), conductor);
      writeFileSync(join(data, "..", "conductor-runtime-manifest.json"), JSON.stringify({ schema: "ConductorRuntimeManifestV1", fileName: "conductor-runtime.cjs", sha256: createHash("sha256").update(conductor).digest("hex") }));
      const result = await runInstall(data, "writer-inventory", sidecar, join(data, "..", "home"));
      const produced: string[] = [];
      const walk = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          if (entry.isDirectory()) walk(path);
          else produced.push(path);
        }
      };
      walk(data);
      expect(result.stderr).not.toContain("packaged connectd sidecar is missing");
      expect(produced.length).toBeGreaterThan(2);
      for (const path of produced) expect(isConnectOwnedDataPath(path, data), path).toBe(true);
    });
  }, 15_000);

  macOnly(`does not mutate an unowned directory for stop, refused remove, or direct daemon startup${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      mkdirSync(join(data, "Some Other App"), { recursive: true });
      writeFileSync(join(data, "my-important-notes.txt"), "keep exactly\n");
      writeFileSync(join(data, "Some Other App", "state.db"), "foreign\n");
      const before = snapshotDirectory(data);

      const stop = await runLifecycle(data, ["stop"], "foreign-stop");
      expect(stop.code).toBe(0);
      expect(snapshotDirectory(data)).toEqual(before);

      const remove = await runLifecycle(data, ["uninstall", "--remove"], "foreign-remove");
      expect(remove.code).not.toBe(0);
      expect(remove.stderr).toContain("state removal refused");
      expect(snapshotDirectory(data)).toEqual(before);

      const child = spawn(process.execPath, [daemon], {
        cwd: root,
        env: { ...process.env, HOME: join(data, "home"), ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: join(data, "connectd.sock") },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
      const code = await new Promise<number>((resolve) => child.on("close", (value) => resolve(value ?? 1)));
      // A refused start reports once and exits 0, so launchd's crash-only KeepAlive does not respawn it.
      expect(code).toBe(0);
      expect(stderr).toContain(refusal);
      expect(snapshotDirectory(data)).toEqual(before);
    });
  });

  macOnly(`normalises a closed last-writer database through public preserve${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".connect-owner"), ownershipMarker, { mode: 0o600 });
      const database = join(data, "connect.sqlite");
      const owner = openOwnerDatabase(database);
      const writer = new DatabaseSync(database);
      // The migration chain already owns this table, so the probe writes a real
      // row. That is what preserve has to carry through untouched.
      writer.exec("INSERT INTO model_connections (connection_id, authority_id, provider, endpoint, label, enabled, generation, lifecycle_state, credential_kind, credential_locator, account_label, plan_id, plan_digest, created_at, updated_at, revision) VALUES ('probe', 'local', 'ollama', 'http://127.0.0.1:11434/v1', 'closed-last-writer', 1, 1, 'connected', 'none', NULL, NULL, 'probe-plan', '0000000000000000000000000000000000000000000000000000000000000000', '2026-08-19T09:00:00.000Z', '2026-08-19T09:00:00.000Z', 1);");
      writer.close();
      owner.close();
      const before = readFileSync(database);
      expect(before[18]).toBe(2);
      expect(before[19]).toBe(2);
      expect(existsSync(`${database}-wal`)).toBe(false);
      expect(existsSync(`${database}-shm`)).toBe(false);

      const result = await runLifecycle(data, ["uninstall", "--preserve"], "closed-last-writer");
      expect(result.code, result.stderr).toBe(0);
      const after = readFileSync(database);
      expect(after[18]).toBe(1);
      expect(after[19]).toBe(1);
      expect(existsSync(`${database}-wal`)).toBe(false);
      expect(existsSync(`${database}-shm`)).toBe(false);
      const readOnly = () => {
        const reader = new DatabaseSync(database, { readOnly: true });
        try { return ["application_id", "user_version", "integrity_check"].map((pragma) => String(Object.values(reader.prepare(`PRAGMA ${pragma}`).get() ?? {})[0])).concat(reader.prepare("SELECT label FROM model_connections").all().map((row) => String(row.label))); } finally { reader.close(); }
      };
      expect(readOnly()).toEqual([String(0x45434f4e), String(latestSchemaVersion), "ok", "closed-last-writer"]);
      const first = { hash: createHash("sha256").update(readFileSync(database)).digest("hex"), mtimeMs: lstatSync(database).mtimeMs };
      expect(readOnly()).toEqual([String(0x45434f4e), String(latestSchemaVersion), "ok", "closed-last-writer"]);
      const second = { hash: createHash("sha256").update(readFileSync(database)).digest("hex"), mtimeMs: lstatSync(database).mtimeMs };
      expect(second).toEqual(first);
    });
  });

  macOnly(`leaves a foreign directory byte-for-byte untouched on preserve${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      mkdirSync(join(data, "foreign"), { recursive: true });
      writeFileSync(join(data, "foreign", "sentinel.txt"), "foreign bytes\n");
      const before = snapshotDirectory(data);
      const result = await runLifecycle(data, ["uninstall", "--preserve"], "foreign-preserve");
      expect(result.code, result.stderr).toBe(0);
      expect(snapshotDirectory(data)).toEqual(before);
    });
  });

  macOnly(`succeeds as a no-op when an owned directory has no database${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".connect-owner"), ownershipMarker, { mode: 0o600 });
      const before = snapshotDirectory(data);
      const result = await runLifecycle(data, ["uninstall", "--preserve"], "no-database-preserve");
      expect(result.code, result.stderr).toBe(0);
      expect(snapshotDirectory(data)).toEqual({ ...before, "connectd-lifecycle.sqlite": "" });
      expect(existsSync(join(data, "connect.sqlite"))).toBe(false);
    });
  });

  macOnly(`removes every runtime generation and interrupted sidecar copy before releasing ownership${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".connect-owner"), ownershipMarker, { mode: 0o600 });
      for (const version of ["0.1.0-c0.0", "0.2.0"]) {
        const runtime = join(data, "runtime", version);
        mkdirSync(runtime, { recursive: true });
        writeFileSync(join(runtime, "connectd-macos-arm64"), `${version}\n`);
        writeFileSync(join(runtime, "runtime-manifest.json"), `${version}\n`);
        writeFileSync(join(runtime, `connectd-macos-arm64.tmp-${version === "0.2.0" ? 22 : 11}`), "interrupted\n");
      }
      const removed = await runLifecycle(data, ["uninstall", "--remove"], "runtime-upgrade-remove");
      expect(removed.code).toBe(0);
      expect(existsSync(data)).toBe(false);

      const reinstalled = await runInstall(data, "runtime-upgrade-reinstall");
      expect(reinstalled.code).not.toBe(0);
      expect(reinstalled.stderr).toContain("packaged connectd sidecar is missing");
      expect(reinstalled.stderr).not.toContain(refusal);
      expect(readFileSync(join(data, ".connect-owner"), "utf8")).toBe(ownershipMarker);
    });
  });

  macOnly(`removes nested Connect-owned artifacts rather than leaving an empty data root${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".connect-owner"), ownershipMarker, { mode: 0o600 });
      mkdirSync(join(data, "artifacts", "sha256"), { recursive: true });
      writeFileSync(join(data, "artifacts", "sha256", "immutable-output"), "bytes\n", { mode: 0o600 });
      const removed = await runLifecycle(data, ["uninstall", "--remove"], "nested-artifact-remove");
      expect(removed.code, removed.stderr).toBe(0);
      expect(existsSync(data)).toBe(false);
    });
  });

  macOnly(`removes Connect-owned state while retaining unknown files${macOnlyReason}`, async () => {
    await withDataDirectory(async (data) => {
      writeFileSync(join(data, ".connect-owner"), ownershipMarker, { mode: 0o600 });
      const database = new DatabaseSync(join(data, "connect.sqlite"));
      database.exec("PRAGMA application_id = 0x45434f4e; PRAGMA user_version = 1;");
      database.close();
      const sentinel = join(data, "operator-sentinel.txt");
      writeFileSync(sentinel, "keep exactly\n");
      const removed = await runLifecycle(data, ["uninstall", "--remove"], "foreign-survives");
      expect(removed.code, removed.stderr).toBe(0);
      expect(readFileSync(sentinel, "utf8")).toBe("keep exactly\n");
      expect(existsSync(join(data, ".connect-owner"))).toBe(false);
      expect(existsSync(join(data, "connect.sqlite"))).toBe(false);
    });
  });

});
