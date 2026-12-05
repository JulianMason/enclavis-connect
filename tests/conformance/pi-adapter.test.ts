import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPiAdapter } from "../../packages/connect/src/internal/agents/adapters/pi.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import { writeFakeBinary } from "../support/fake-binary.js";

const installation = (path: string): AgentInstallationV1 => ({ agentId: "pi", displayName: "Pi", binaryPath: "/opt/homebrew/bin/pi", binaryVersion: "0.80.3", configPath: path, supported: true });
const surface: ConnectSurfaceV1 = { modelOrigin: "http://127.0.0.1:43121", tokenEnvName: "ENCLAVIS_CONNECT_TOKEN", modelKey: "small" };

describe("the Pi configuration Connect writes", () => {
  it("uses Pi's documented provider schema without persisting a pass", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-pi-"));
    try {
      const adapter = createPiAdapter({ agentDir: directory });
      const original = '{\n  "providers": {\n    "owner": { "baseUrl": "https://owner.invalid" }\n  }\n}\n';
      const compiled = adapter.compileManagedFragment(installation(join(directory, "models.json")), original, surface);
      expect(compiled?.bytes).toContain('"api": "openai-responses"');
      expect(compiled?.bytes).toContain('"apiKey": "$ENCLAVIS_CONNECT_TOKEN"');
      expect(compiled?.bytes).toContain('"authHeader": true');
      expect(compiled?.bytes).toContain('"owner"');
      expect(compiled?.bytes).not.toContain("sk-");
      expect(adapter.holdsConnect(compiled?.bytes, surface.modelOrigin)).toBe(true);
      const launched = adapter.launchArguments(installation(join(directory, "models.json")), compiled?.bytes, ["--print", "hello"]);
      expect(launched?.slice(0, 2)).toEqual(["--extension", expect.stringMatching(/pi-connect-extension\.mjs$/)]);
      expect(launched?.slice(2)).toEqual(["--model", "enclavis-connect/small", "--print", "hello"]);
      expect(adapter.launchArguments(installation(join(directory, "models.json")), compiled?.bytes, ["--model", "owner/model"])).toBeUndefined();
      const removed = adapter.removeManagedFragment(installation(join(directory, "models.json")), compiled?.bytes, { fileExistedBefore: true, restoreBytes: original, sourceMatchesManaged: true });
      expect(removed?.bytes).toBe(original);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("detects the real Pi version boundary and routes a tool-bearing plan through its shipped extension", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-pi-"));
    try {
      writeFakeBinary(join(directory, "pi"), '#!/bin/sh\n[ "$1" = "--version" ] && echo "0.80.3"\n');
      const adapter = createPiAdapter({ searchPath: directory, agentDir: directory });
      expect((await adapter.detect())?.supported).toBe(true);
      const compiled = adapter.compileManagedFragment(installation(join(directory, "models.json")), undefined, { ...surface, toolUrl: "http://127.0.0.1:43121/mcp" });
      expect(compiled?.redactedChanges).toContain("When Connect starts Pi, it adds Connect's tools. They talk only to Connect on this Mac.");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("keeps the inherited launch environment while replacing Pi's ephemeral Connect pass", async () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-pi-"));
    const inheritedName = "ENCLAVIS_CONNECT_PI_CANARY_ENV_TEST";
    const previous = process.env[inheritedName];
    try {
      // The Git for Windows shell names folders its own way, so on Windows Node compares the working folder.
      const inAgentFolder = process.platform === "win32"
        ? `'${process.execPath}' -e 'const { realpathSync } = require("node:fs"); process.exit(realpathSync.native(process.cwd()) === realpathSync.native(${JSON.stringify(directory)}) ? 0 : 1)'`
        : `[ "\$(/bin/pwd -P)" = "${realpathSync(directory)}" ]`;
      const binary = writeFakeBinary(join(directory, "pi"), `#!/bin/sh\n[ "\$${inheritedName}" = "kept" ] && [ "\$ENCLAVIS_CONNECT_MODEL_ORIGIN" = "${surface.modelOrigin}" ] && [ "\$ENCLAVIS_CONNECT_TOKEN" = "test-pass" ] && [ "\$PI_CODING_AGENT_DIR" = "${directory}" ] && ${inAgentFolder}\n`);
      process.env[inheritedName] = "kept";
      const adapter = createPiAdapter({ agentDir: directory });
      await expect(adapter.runCanary({ installation: { ...installation(join(directory, "models.json")), binaryPath: binary }, surface, grantToken: "test-pass", budgetMs: 5_000 }, "model")).resolves.toMatchObject({ ran: true });
    } finally {
      if (previous === undefined) delete process.env[inheritedName]; else process.env[inheritedName] = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("removes only its provider when a repair's managed bytes equal the owner's drifted pre-image", () => {
    const directory = mkdtempSync(join(tmpdir(), "enclavis-connect-pi-"));
    try {
      const adapter = createPiAdapter({ agentDir: directory });
      const path = join(directory, "models.json");
      const original = '{\n  "c3LiveOwnerDrift": "kept",\n  "providers": {}\n}\n';
      const compiled = adapter.compileManagedFragment(installation(path), original, surface);
      // A repair that only observes this unrelated owner field can be a
      // bytewise no-op. Local AgentAccess marks it non-exact for removal, so
      // Pi must take out only the provider rather than restore the same bytes.
      const removed = adapter.removeManagedFragment(installation(path), compiled?.bytes, { fileExistedBefore: true, restoreBytes: compiled?.bytes, sourceMatchesManaged: false });
      const parsed = JSON.parse(removed?.bytes ?? "{}");
      expect(parsed.c3LiveOwnerDrift).toBe("kept");
      expect(parsed.providers?.["enclavis-connect"]).toBeUndefined();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
