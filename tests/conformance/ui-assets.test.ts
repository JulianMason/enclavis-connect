import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { uiFiles } from "../../scripts/ui-build-digest.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

describe("desktop provider module packaging", () => {
  it("keeps provider modules in every shared UI asset graph", () => {
    expect(uiFiles).toContain("model-provider-directory.js");
    expect(uiFiles).toContain("oauth-public-clients.js");
    for (const name of uiFiles) expect(existsSync(join(root, "apps/desktop/src", name))).toBe(true);

    const daemonBuild = readFileSync(join(root, "scripts/build-daemon.mjs"), "utf8");
    const generated = readFileSync(join(root, "packages/connect/src/internal/ui-assets.generated.ts"), "utf8");
    expect(daemonBuild).toContain("modelProviderDirectory");
    expect(daemonBuild).toContain("oauthPublicClients");
    expect(generated).toContain("modelProviderDirectory");
    expect(generated).toContain("oauthPublicClients");
  });
});
