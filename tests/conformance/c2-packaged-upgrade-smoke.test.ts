import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { canStartC2AfterC1, c1StateConfigFromEnvironment, hasPopulatedPresetCatalogue, packagedUpgradeEnvironment, sanitizeReviewDiagnostic, verifyPhysicalUpgradeBindings } from "../../scripts/c2-packaged-upgrade-smoke.mjs";
import { selectPublicPanel } from "../../scripts/observe-public-ui.mjs";

const sha = "a".repeat(64);
const artifactSha = createHash("sha256").update("artifact").digest("hex");
const inventory = (suffix: string) => ({
  artifact_set_sha256: suffix === "c1" ? sha : "b".repeat(64),
  daemon_sidecar_sha256: suffix === "c1" ? "c".repeat(64) : "d".repeat(64),
  app_executable_sha256: "e".repeat(64),
  ui_build_sha256: "f".repeat(64),
  artifacts: [{ relative_path: `artifacts/${suffix}.tgz`, sha256: artifactSha }, { relative_path: `artifacts/${suffix}.dmg`, sha256: artifactSha }],
});

describe("physical C2 packaged upgrade smoke", () => {
  it("binds both exact npm and DMG files to distinct release inventories", async () => {
    const c1Root = await mkdtemp("/tmp/c2-c1-"); const c2Root = await mkdtemp("/tmp/c2-c2-");
    for (const [root, suffix] of [[c1Root, "c1"], [c2Root, "c2"]] as const) {
      await mkdir(join(root, "artifacts"));
      await writeFile(join(root, "artifacts", `${suffix}.tgz`), "artifact"); await writeFile(join(root, "artifacts", `${suffix}.dmg`), "artifact");
    }
    expect(verifyPhysicalUpgradeBindings({ c1ArtifactRoot: c1Root, c1Inventory: inventory("c1"), c2ArtifactRoot: c2Root, c2Inventory: inventory("c2") })).toMatchObject({ c1: { artifact_set_sha256: sha }, c2: { artifact_set_sha256: "b".repeat(64) } });
  });

  it("refuses equal artifact sets before any Desktop process can start", async () => {
    const root = await mkdtemp("/tmp/c2-equal-"); await mkdir(join(root, "artifacts"));
    await writeFile(join(root, "artifacts", "c1.tgz"), "artifact"); await writeFile(join(root, "artifacts", "c1.dmg"), "artifact");
    const same = inventory("c1");
    expect(() => verifyPhysicalUpgradeBindings({ c1ArtifactRoot: root, c1Inventory: same, c2ArtifactRoot: root, c2Inventory: same })).toThrow(/identical/);
  });

  it("does not allow C2 to start while the C1 daemon remains reachable", () => {
    expect(canStartC2AfterC1({ c1Stopped: false, socketExists: true })).toBe(false);
    expect(canStartC2AfterC1({ c1Stopped: true, socketExists: false })).toBe(true);
  });

  it("accepts subscription OAuth or an explicit direct model for C1 replay", () => {
    expect(() => c1StateConfigFromEnvironment({})).toThrow(/requires C2_LIVE_MODEL_ENDPOINT/);
    expect(() => c1StateConfigFromEnvironment({ C2_LIVE_MODEL_ENDPOINT: "https://model.example", C2_LIVE_MODEL_PROVIDER: "opencode", C2_LIVE_MODEL_NAME: "zen", C2_LIVE_TOOL_SOURCE: "file:///tmp/not-a-live-source" })).toThrow(/requires an explicit C2_LIVE_TOOL_SOURCE URL/);
    expect(c1StateConfigFromEnvironment({ C2_LIVE_MODEL_ENDPOINT: "https://model.example", C2_LIVE_MODEL_PROVIDER: "opencode", C2_LIVE_MODEL_NAME: "zen", C2_LIVE_TOOL_SOURCE: "https://tools.example/mcp" })).toMatchObject({ model: { endpoint: "https://model.example" }, tool: { source: "https://tools.example/mcp" } });
    expect(c1StateConfigFromEnvironment({ C2_LIVE_MODEL_AUTH: "oauth", C2_LIVE_TOOL_SOURCE: "https://tools.example/mcp" })).toMatchObject({ model: { auth: "oauth", oauthProfile: "codex_subscription" }, tool: { source: "https://tools.example/mcp" } });
    expect(() => c1StateConfigFromEnvironment({ C2_LIVE_MODEL_AUTH: "oauth", C2_LIVE_MODEL_KEY_FILE: "/tmp/key", C2_LIVE_TOOL_SOURCE: "https://tools.example/mcp" })).toThrow(/subscription OAuth.*API-key credential/);
  });

  it("keeps review diagnostics bounded and never includes the model key", () => {
    const diagnostic = sanitizeReviewDiagnostic({ preset_option_count: 87, model_fields: { provider_present: true, endpoint_present: true, name_present: true, key_present: true, key: "owner-secret" }, review_disabled: false, plan_hidden: true, message: "Saving this change…" });
    expect(diagnostic).toEqual({ preset_option_count: 87, model_fields: { provider_present: true, endpoint_present: true, name_present: true, key_present: true }, review_disabled: false, plan_hidden: true, message: "Saving this change…" });
    expect(JSON.stringify(diagnostic)).not.toContain("owner-secret");
  });

  it("requires the direct-source form without imposing C2 catalogue breadth on C1", () => {
    expect(hasPopulatedPresetCatalogue(false)).toBe(false);
    expect(hasPopulatedPresetCatalogue(true)).toBe(true);
  });

  it("uses the visible Desktop home action before waiting for a panel form", async () => {
    const calls: string[] = [];
    const observer = { cdp: { evaluate: async (expression: string) => {
      calls.push(expression);
      return expression.includes("sessionStorage") || expression.includes("querySelectorAll") ? true : "Connect a tool source";
    } } };
    // SAFETY: this minimal test double implements the only observer method used by selectPublicPanel.
    await expect(selectPublicPanel(observer as never, { href: "#add-tool", expectedText: ["Connect a tool source"] })).resolves.toBe("Connect a tool source");
    expect(calls[1]).toContain("a.home-action");
  });

  it("keeps the login HOME for Keychain while isolating Connect data", () => {
    const environment = packagedUpgradeEnvironment({ staging: "/tmp/c2-staging", userHome: "/Users/tester", inherited: { PATH: "/bin" } });
    expect(environment.HOME).toBe("/Users/tester");
    expect(environment.ENCLAVIS_CONNECT_DATA_DIR).toBe("/tmp/c2-staging/Library/Application Support/Enclavis Connect");
    expect(environment.ENCLAVIS_CONNECT_SOCKET).toBe("/tmp/c2-staging/connectd.sock");
  });
});
