import { describe, expect, it } from "vitest";
import { parseTauriProcessObservation, selectTauriProcessTree } from "../../scripts/c0-live.mjs";
import { containsHostPath, redactHostPaths } from "../../scripts/host-path.mjs";

const redactRecursively = (value: unknown, privateValues: readonly string[]): unknown => {
  if (typeof value === "string") return redactHostPaths(privateValues.reduce((current, privateValue) => current.replaceAll(privateValue, "<private-redacted>"), value));
  if (Array.isArray(value)) return value.map((entry) => redactRecursively(entry, privateValues));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactRecursively(entry, privateValues)]));
  return value;
};

const hostPath = (root: string, ...parts: string[]) => ["", root, ...parts].join("/");

describe("C0 failure diagnostics", () => {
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
