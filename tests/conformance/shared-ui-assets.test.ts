import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { uiFiles } from "../../scripts/ui-build-digest.mjs";

const root = new URL("../..", import.meta.url).pathname;
const sourceRoot = join(root, "apps/desktop/src");
const localImports = (name: string): string[] => [...readFileSync(join(sourceRoot, name), "utf8").matchAll(/from\s+["']\.\/([^"']+\.js)["']/g)].map((match) => match[1]!);

describe("the shared browser and Desktop UI asset set", () => {
  it("ships every local module reachable from the app entrypoint", () => {
    const visited = new Set<string>();
    const visit = (name: string): void => {
      if (visited.has(name)) return;
      visited.add(name);
      for (const imported of localImports(name)) visit(join(dirname(name), imported));
    };

    visit("app.js");
    expect(uiFiles).toEqual(expect.arrayContaining([...visited]));
  });
});
