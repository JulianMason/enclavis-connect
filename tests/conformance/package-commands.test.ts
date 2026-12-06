import { afterEach, describe, expect, it } from "vitest";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startControlServer } from "../../packages/connect/src/internal/control/control-server.js";
import { handlePackagePrepare, parsePackageCommand } from "../../packages/connect/src/internal/control/package-commands.js";
import type { Packages } from "../../packages/connect/src/packages/index.js";
import type { PackageCommandV1, PackagePlanV1, PackageResultV1 } from "../../packages/connect/src/contracts/types.js";
import { controlEndpoint } from "../../packages/connect/src/internal/control/control-client.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });
interface PackageApplyPayload { readonly planId: string; readonly planDigest: string; readonly decision: "approve" | "deny" }
type PackagePayload = PackageCommandV1 | PackageApplyPayload;
const body = (value: PackagePayload): string => JSON.stringify(value);

describe("the public local Package control boundary", () => {
  it("parses only owner-shaped Package commands", () => {
    expect(parsePackageCommand({ kind: "install", source: { kind: "local_directory", rootPath: "/tmp/skill", locator: "file:///skill" }, label: "Skill", license: "MIT", desiredState: "enabled" })).toEqual({ kind: "install", source: { kind: "local_directory", rootPath: "/tmp/skill", locator: "file:///skill" }, label: "Skill", license: "MIT", desiredState: "enabled" });
    expect(parsePackageCommand({ kind: "install", source: { kind: "local_directory", rootPath: "/tmp/skill", locator: "file:///skill" }, label: "Skill", license: "MIT", desiredState: "bad" })).toBeUndefined();
    expect(parsePackageCommand({ kind: "update", packageId: "skill.example", revision: 1, source: { kind: "local_directory", rootPath: "/tmp/skill-v2", locator: "file:///skill-v2" }, label: "Skill v2", license: "MIT" })).toEqual({ kind: "update", packageId: "skill.example", revision: 1, source: { kind: "local_directory", rootPath: "/tmp/skill-v2", locator: "file:///skill-v2" }, label: "Skill v2", license: "MIT" });
    expect(parsePackageCommand({ kind: "install", source: { kind: "generated_descriptor", capabilityId: "graphql:anilist" }, label: "AniList", license: "MIT", desiredState: "enabled" })).toEqual({ kind: "install", source: { kind: "generated_descriptor", capabilityId: "graphql:anilist" }, label: "AniList", license: "MIT", desiredState: "enabled" });
    expect(parsePackageCommand({ kind: "install", source: { kind: "generated_descriptor", capabilityId: "graphql:anilist", locator: "caller-controlled" }, label: "AniList", license: "MIT", desiredState: "enabled" })).toBeUndefined();
    expect(parsePackageCommand({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: "/tmp/plugin", locator: "file:///plugin" }, label: "Claude plugin", license: "MIT", desiredState: "enabled" })).toEqual({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: "/tmp/plugin", locator: "file:///plugin" }, label: "Claude plugin", license: "MIT", desiredState: "enabled" });
    expect(parsePackageCommand({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: "relative/plugin", locator: "file:///plugin" }, label: "Claude plugin", license: "MIT", desiredState: "enabled" })).toBeUndefined();
    expect(parsePackageCommand({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: "/tmp/plugin", locator: "file:///plugin", unsupported: [] }, label: "Claude plugin", license: "MIT", desiredState: "enabled" })).toBeUndefined();
    expect(parsePackageCommand({ kind: "install", source: { kind: "claude_plugin_directory", rootPath: "/tmp/plugin", locator: "file:///plugin" }, label: "Claude plugin", license: "MIT", desiredState: "enabled", unsupported: [] })).toBeUndefined();
    expect(parsePackageCommand({ kind: "retarget", packageId: "skill.example", revision: 1, targetAttachmentId: "claude-code", targetAttachmentGeneration: 3 })).toEqual({ kind: "retarget", packageId: "skill.example", revision: 1, targetAttachmentId: "claude-code", targetAttachmentGeneration: 3 });
    expect(parsePackageCommand({ kind: "enable", packageId: "skill.example", revision: 1 })).toEqual({ kind: "enable", packageId: "skill.example", revision: 1 });
  });

  it("routes prepare and apply through the Unix local-control interface", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-package-control-"));
    const socketPath = join(root, "control.sock");
    const plan: PackagePlanV1 = { schema: "PackagePlanV1", status: "ready", planId: "package-plan", planDigest: "a".repeat(64), command: { kind: "install", source: { kind: "local_directory", rootPath: "/tmp/skill", locator: "file:///skill" }, label: "Skill", license: "MIT", desiredState: "enabled" }, manifest: { schema: "PackageManifestV1", packageId: "skill.example", revision: 1, label: "Skill", source: { kind: "local_directory", rootPath: "/tmp/skill", locator: "file:///skill" }, license: "MIT", rootSha256: "b".repeat(64), contributions: [] }, expiresAt: "2099-01-01T00:00:00.000Z" };
    const result: PackageResultV1 = { schema: "PackageResultV1", status: "applied", planId: "package-plan", packageId: "skill.example", revision: 1, installationId: "installation-1", lifecycleState: "enabled" };
    const packages: Packages = { snapshot: async () => ({ schema: "PackageSnapshotV1", packages: [] }), prepare: async () => plan, apply: async () => result };
    // SAFETY: the control-server conformance only exercises Package routing;
    // these unrelated owner ports are never reached by the two requests.
    const empty = {} as never;
    const server = await startControlServer({ projection: empty, database: empty, browser: empty, connections: empty, agents: empty, agent: empty, grants: empty, packages, agentIds: [], socketPath });
    cleanup.push(async () => { await server.close(); rmSync(root, { recursive: true, force: true }); });
    const call = (path: string, payload: PackagePayload): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
      const raw = body(payload);
      const request = httpRequest({ socketPath: controlEndpoint(socketPath), path, method: "POST", headers: { host: "connectd", "content-type": "application/json", "content-length": Buffer.byteLength(raw) } }, (response) => { let value = ""; response.setEncoding("utf8"); response.on("data", (chunk: string) => { value += chunk; }); response.on("end", () => resolve({ status: response.statusCode ?? 0, body: value })); });
      request.on("error", reject); request.end(raw);
    });
    expect(await call("/v1/control/action", { schema: "connect.control.v1", actionId: "packages.install", operation: "prepare", input: plan.command })).toEqual({ status: 200, body: `${JSON.stringify(plan)}\n` });
    // An install gives power, so a plain socket caller is sent to the Connect window. Turning a Package off is not.
    expect(await call("/v1/control/action", { schema: "connect.control.v1", actionId: "packages.install", operation: "commit", input: { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" } })).toMatchObject({ status: 403 });
    expect(await call("/v1/control/action", { schema: "connect.control.v1", actionId: "packages.install", operation: "prepare", input: { kind: "disable", packageId: "skill.example", revision: 1 } })).toMatchObject({ status: 200 });
    expect(await call("/v1/control/action", { schema: "connect.control.v1", actionId: "packages.install", operation: "commit", input: { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" } })).toEqual({ status: 200, body: `${JSON.stringify(result)}\n` });
  });

  it("uses the same parser at the direct handler seam", async () => {
    const asked: PackageCommandV1[] = [];
    const packages: Packages = { snapshot: async () => ({ schema: "PackageSnapshotV1", packages: [] }), prepare: async (command) => { asked.push(command); return { schema: "PackagePlanV1", planId: "p", status: "rejected", reason: "invalid_command" }; }, apply: async () => ({ schema: "PackageResultV1", status: "rejected", planId: "unused", reason: "owner_denied" }) };
    expect(await handlePackagePrepare(packages, "not-json")).toMatchObject({ status: 400 });
    expect(await handlePackagePrepare(packages, body({ kind: "enable", packageId: "skill.example", revision: 1 }))).toMatchObject({ status: 200 });
    expect(asked).toEqual([{ kind: "enable", packageId: "skill.example", revision: 1 }]);
  });
});
