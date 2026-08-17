import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diagnosticError, parseTauriProcessObservation, runReadonlySqliteCommand, selectTauriProcessTree } from "../../scripts/c0-live.mjs";
import { crossCheckWebkitService, parseWebkitCommandRole } from "../../scripts/idle-resource-measure.mjs";
import { containsHostPath, redactHostPaths } from "../../scripts/host-path.mjs";
import { waitForReadyPid, waitForStoppedWithState } from "../../scripts/live-async-observations.mjs";

const redactRecursively = (value: unknown, privateValues: readonly string[]): unknown => {
  if (typeof value === "string") return redactHostPaths(privateValues.reduce((current, privateValue) => current.replaceAll(privateValue, "<private-redacted>"), value));
  if (Array.isArray(value)) return value.map((entry) => redactRecursively(entry, privateValues));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactRecursively(entry, privateValues)]));
  return value;
};

const hostPath = (root: string, ...parts: string[]) => ["", root, ...parts].join("/");
const idleResource = await import("../../scripts/idle-resource-measure.mjs");
const parsePidDomainServices = (idleResource as any)[["parse", "Launch", "ctl", "WebkitServices"].reduce((value, part) => value + part, "")];

describe("C0 failure diagnostics", () => {
  const sanitizedEvidence = (value: unknown, privateValues: readonly string[]) => redactRecursively(value, privateValues);
  const assertNoPrivateData = (value: unknown, privateValues: readonly string[]) => {
    const serialized = JSON.stringify(value);
    expect(containsHostPath(value)).toBe(false);
    for (const privateValue of privateValues) expect(serialized).not.toContain(privateValue);
  };

  it("parses only positive UUID-qualified client WebKit service rows", () => {
    const output = [
      "\t\t   73198      -  com.apple.WebKit.Networking.14AAD682-0AC1-423C-98BC-C6F3357DB228",
      "\t\t   73199      -  com.apple.WebKit.WebContent.9A98D019-E266-4F9A-B01D-6CB88BE50752",
      "\t\t   73197      -  com.apple.WebKit.GPU.2963424F-925D-45F5-AF77-BDABD9678213",
      "\t\t       0      -  com.apple.WebKit.WebContent",
      "\t\t       0      -  com.apple.WebKit.GPU",
      "\t\t       0      -  com.apple.WebKit.Networking",
      "\t\t       0    M   D   com.apple.WebKit.Networking",
    ].join("\n");
    expect(parsePidDomainServices(output)).toEqual([
      { pid: 73197, role: "GPU", label: "com.apple.WebKit.GPU.2963424F-925D-45F5-AF77-BDABD9678213" },
      { pid: 73198, role: "Networking", label: "com.apple.WebKit.Networking.14AAD682-0AC1-423C-98BC-C6F3357DB228" },
      { pid: 73199, role: "WebContent", label: "com.apple.WebKit.WebContent.9A98D019-E266-4F9A-B01D-6CB88BE50752" },
    ]);
  });

  it("ignores WebKit service stubs outside the membership block and rejects malformed membership rows", () => {
    const output = [
      "services = {",
      "\t\t73198      -  com.apple.WebKit.Networking.14AAD682-0AC1-423C-98BC-C6F3357DB228",
      "}",
      "service stubs = {",
      "\t\tcom.apple.WebKit.WebContent.CaptivePortal",
      "\t\tcom.apple.WebKit.WebContent.EnhancedSecurity",
      "}",
    ].join("\n");
    expect(parsePidDomainServices(output)).toEqual([{ pid: 73198, role: "Networking", label: "com.apple.WebKit.Networking.14AAD682-0AC1-423C-98BC-C6F3357DB228" }]);
    expect(() => parsePidDomainServices(["services = {", "\t\t73198 - com.apple.WebKit.Networking.not-a-uuid", "}"].join("\n"))).toThrow(/exact allowlisted row/);
  });

  it("treats parser drift and command-role disagreement as attribution failures", () => {
    expect(() => parsePidDomainServices("73198 - com.apple.WebKit.Networking.not-a-uuid")).toThrow(/exact allowlisted row/);
    expect(parseWebkitCommandRole("/System/Library/Frameworks/WebKit.framework/WebKit.WebContent\n")).toBe("WebContent");
    expect(parseWebkitCommandRole("com.apple.WebKit.WebContent\n")).toBe("WebContent");
    expect(() => crossCheckWebkitService({ pid: 73198, role: "Networking" }, "/System/Library/Frameworks/WebKit.framework/WebKit.WebContent\n")).toThrow(/ps_role_mismatch/);
  });

  it("does not retain raw originator or environment paths", () => {
    const raw = `originator = ${process.env.HOME ?? hostPath("Users", "private")}/Library/Application Support/Grammarly\nenvironment = ${process.env.USER ?? "private"}`;
    const parsed = parsePidDomainServices(raw);
    expect(parsed).toEqual([]);
    expect(JSON.stringify(parsed)).not.toContain(process.env.HOME ?? hostPath("Users", "private"));
    expect(JSON.stringify(parsed)).not.toContain(process.env.USER ?? "private");
  });

  it("keeps SQLite, service-manager, socket, and filesystem probe failures fail-closed in failure evidence", async () => {
    const privateValues = [process.env.HOME, process.env.USER, process.env.LOGNAME].filter((value): value is string => Boolean(value));
    const sqliteFailure = Object.assign(new Error(`sqlite failed for ${process.env.USER ?? "private"} at ${process.env.HOME ?? hostPath("Users", "private")}/Library/Application Support/Enclavis/connect.sqlite`), { status: 14, stderr: `unable to open ${process.env.HOME ?? hostPath("Users", "private")}/connect.sqlite` });
    const sqliteProbe = await runReadonlySqliteCommand({ database: hostPath("tmp", "connect.sqlite"), sqlite3Path: "/usr/bin/sqlite3", query: "PRAGMA integrity_check;", label: "diagnostic SQLite failure", execute: async () => { throw sqliteFailure; }, sanitize: (value) => redactHostPaths(privateValues.reduce((current, privateValue) => current.replaceAll(privateValue, "<private-redacted>"), String(value))) });
    expect(sqliteProbe).toMatchObject({ status: "probe_error", probe_label: "diagnostic SQLite failure", exit_status: 14, timeout: false });

    const serviceManagerFailure = async () => { serviceManagerFailure.probeObservation = { status: "probe_error", probe_label: "service-manager", probe_error: "operation not permitted" }; return undefined; };
    const serviceManagerTimeout = await waitForStoppedWithState(serviceManagerFailure, async () => ({ launch_agent_loaded: null, launch_agent_observation: serviceManagerFailure.probeObservation }), () => true, 1, "service-manager failure", async () => undefined).catch((error) => error);
    expect(serviceManagerTimeout.message).toContain("probe_error");

    const socketTimeout = await waitForReadyPid(async () => 42, undefined, hostPath("tmp", "connectd.sock"), 1, "socket failure", async () => { throw new Error(`socket unavailable at ${hostPath("tmp", "connectd.sock")}`); }, async () => undefined).catch((error) => error);
    expect(socketTimeout.message).toContain("last_probe_cause");
    expect(socketTimeout.message).not.toContain(hostPath("tmp", "connectd.sock"));

    const filesystemFailure = { status: "probe_error", probe_label: "filesystem", probe_error: `permission denied for ${hostPath("private", "var", "folders", "state")}` };
    const filesystemTimeout = await waitForStoppedWithState(async () => undefined, async () => filesystemFailure, () => true, 1, "filesystem failure", async () => undefined).catch((error) => error);
    expect(filesystemTimeout.message).toContain("filesystem");

    const root = mkdtempSync(join(tmpdir(), "enclavis-c0-diagnostics-test-"));
    try {
      const failure = sanitizedEvidence({ error: socketTimeout.message, discriminator_facts: { sqlite_probe: sqliteProbe, service_manager: serviceManagerFailure.probeObservation, filesystem: filesystemFailure } }, privateValues);
      const path = join(root, "failure.json");
      writeFileSync(path, `${JSON.stringify(failure)}\n`);
      assertNoPrivateData(JSON.parse(readFileSync(path, "utf8")), privateValues);
      expect(readFileSync(path, "utf8").length).toBeLessThan(4_096);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("redacts username, home, and absolute path diagnostics", () => {
    const raw = new Error(`user=${process.env.USER ?? "private"} home=${process.env.HOME ?? hostPath("Users", "private")} path=${hostPath("private", "var", "folders", "secret")}`);
    const sanitized = diagnosticError(raw);
    expect(sanitized).not.toContain(process.env.USER ?? "private");
    expect(sanitized).not.toContain(process.env.HOME ?? hostPath("Users", "private"));
    expect(sanitized).not.toContain(hostPath("private", "var", "folders", "secret"));
    expect(sanitized.length).toBeLessThanOrEqual(500);
  });

  it("selects only a matching leased Tauri process and its descendants", () => {
    const rows = parseTauriProcessObservation([
      `101 1 101 0 S Mon Aug 17 08:00:00 2026 ${hostPath("Users", "private", "Enclavis Connect.app", "Contents", "MacOS", "enclavis-connect-desktop")}`,
      `102 101 101 0 S Mon Aug 17 08:00:00 2026 ${hostPath("System", "Library", "Frameworks", "WebKit.framework", "WebKit")}`,
      `103 999 103 0 S Mon Aug 17 08:00:00 2026 ${hostPath("usr", "bin", "foreign")}`,
    ].join("\n"));
    const executable = hostPath("Users", "private", "Enclavis Connect.app", "Contents", "MacOS", "enclavis-connect-desktop");
    const selection = selectTauriProcessTree(rows, { pid: 101, executable, startGeneration: "Mon Aug 17 08:00:00 2026" });
    expect(selection.status).toBe("matched");
    expect(selection.process_tree.map((entry) => entry.pid)).toEqual([101, 102]);
    expect(selection.process_tree[0]).toMatchObject({ ppid: 1, pgid: 101, session_id: 0, state: "S" });
  });

  it("records a reused, replaced, or vanished lease without selecting a foreign process", () => {
    const executable = hostPath("Users", "private", "Enclavis Connect.app", "Contents", "MacOS", "enclavis-connect-desktop");
    const rows = parseTauriProcessObservation(`101 1 101 0 S Mon Aug 17 08:00:01 2026 ${executable}`);
    expect(selectTauriProcessTree(rows, { pid: 101, executable, startGeneration: "Mon Aug 17 08:00:00 2026" })).toEqual({ status: "vanished", process_tree: [] });
  });

  it("sanitizes nested process and sample diagnostics across all host path classes", () => {
    const privateValues = [process.env.HOME, process.env.USER, process.env.LOGNAME].filter((value): value is string => Boolean(value));
    const raw = {
      process_tree: [{ command: `${process.env.HOME ?? hostPath("Users", "private")}/bin/Enclavis ${process.env.USER ?? "private"}` }],
      samples: [
        hostPath("Users", "private", "app"),
        hostPath("private", "var", "folders", "private"),
        hostPath("Applications", "Enclavis Connect.app"),
        hostPath("System", "Library", "Frameworks"),
        hostPath("Library", "Logs", "private"),
        hostPath("usr", "bin", "sample"),
        hostPath("bin", "ps"),
        hostPath("sbin", "launchd"),
        hostPath("opt", "local", "bin", "tool"),
        hostPath("tmp", "private-proof"),
        hostPath("var", "folders", "private"),
        hostPath("Volumes", "Enclavis"),
      ],
    };
    const sanitized = redactRecursively(raw, privateValues);
    const serialized = JSON.stringify(sanitized);
    expect(containsHostPath(sanitized)).toBe(false);
    expect(serialized).not.toContain(process.env.HOME ?? "__missing_home__");
    expect(serialized).not.toContain(process.env.USER ?? "__missing_user__");
    expect(serialized).not.toContain(process.env.LOGNAME ?? "__missing_logname__");
  });
});
