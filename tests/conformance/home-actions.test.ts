import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "../..");
const html = readFileSync(join(root, "apps/desktop/src/index.html"), "utf8");

describe("Home primary actions", () => {
  it("keeps the six owner routes in the plan's exact order", () => {
    const actions = [...html.matchAll(/<a class="home-action[^>]*" href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((match) => ({ target: match[1], label: match[2] }));
    expect(actions).toEqual([
      { label: "Add models", target: "#add-model" },
      { label: "Attach agents", target: "#agents-panel" },
      { label: "Manage Toolkits", target: "#toolkits-panel" },
      { label: "Enable Skills", target: "#packages-panel" },
      { label: "Connect apps &amp; data", target: "#add-tool" },
      { label: "Install Packages", target: "#packages-panel" },
    ]);
  });

  it("gives each action a canonical owner surface", () => {
    expect(html).toContain('id="add-model"');
    expect(html).toContain('id="agents-panel"');
    expect(html).toContain('id="packages-panel"');
    expect(html).toContain('id="add-tool"');
    expect(html).toContain('id="package-install"');
  });
});
