import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const packageRoot = join(root, "packages/connect");
const dist = join(packageRoot, "dist");
if (!existsSync(join(root, "apps/web/dist/index.html"))) throw new Error("shared web UI is not built; run pnpm run build:web before building Connect");
rmSync(dist, { recursive: true, force: true });
rmSync(join(packageRoot, "tsconfig.tsbuildinfo"), { force: true });
execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(packageRoot, "tsconfig.json")], { cwd: root, stdio: "inherit" });
const publicDist = join(dist, "public");
mkdirSync(publicDist, { recursive: true });
rmSync(join(dist, "ui"), { recursive: true, force: true });
cpSync(join(root, "apps/web/dist"), join(dist, "ui"), { recursive: true });
cpSync(join(packageRoot, "src/runtime/pi-connect-extension.mjs"), join(dist, "runtime", "pi-connect-extension.mjs"));
// npm installs the package's own dependencies beside it. Bundling them would inline CommonJS
// (ws needs require("events")) into these ESM files, where require does not exist.
const external = Object.keys(JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).dependencies);
// The bundles move away from the skills folder, so each carries the repair doctor's skill text.
const define = { "process.env.ENCLAVIS_CONNECT_DOCTOR_SKILL": JSON.stringify(readFileSync(join(packageRoot, "skills/connect-doctor/SKILL.md"), "utf8")) };
await build({ entryPoints: [join(packageRoot, "src/index.ts")], outfile: join(publicDist, "index.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true, define, external });
await build({ entryPoints: [join(packageRoot, "src/client.ts")], outfile: join(publicDist, "client.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true, define, external });
await build({ entryPoints: [join(packageRoot, "src/cli.ts")], outfile: join(publicDist, "cli.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true, define, external, banner: { js: "// #!/usr/bin/env node" } });
chmodSync(join(publicDist, "cli.js"), 0o755);
