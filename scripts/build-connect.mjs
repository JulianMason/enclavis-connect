import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;
const packageRoot = join(root, "packages/connect");
const dist = join(packageRoot, "dist");
rmSync(dist, { recursive: true, force: true });
rmSync(join(packageRoot, "tsconfig.tsbuildinfo"), { force: true });
execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(packageRoot, "tsconfig.json")], { cwd: root, stdio: "inherit" });
const publicDist = join(dist, "public");
mkdirSync(publicDist, { recursive: true });
rmSync(join(dist, "ui"), { recursive: true, force: true });
cpSync(join(root, "apps/desktop/src"), join(dist, "ui"), { recursive: true });
await build({ entryPoints: [join(packageRoot, "src/index.ts")], outfile: join(publicDist, "index.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true });
await build({ entryPoints: [join(packageRoot, "src/client.ts")], outfile: join(publicDist, "client.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true });
await build({ entryPoints: [join(packageRoot, "src/cli.ts")], outfile: join(publicDist, "cli.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true, banner: { js: "// #!/usr/bin/env node" } });
chmodSync(join(publicDist, "cli.js"), 0o755);
