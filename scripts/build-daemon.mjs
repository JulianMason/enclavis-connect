import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { uiFiles } from "./ui-build-digest.mjs";

const root = new URL("..", import.meta.url).pathname;
const outdir = process.env.ENCLAVIS_CONNECT_DAEMON_OUTDIR ?? join(root, "apps/daemon/dist");
rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });
// main.js is the bootstrap every launch and the SEA package enter: it installs the bounded fatal handler before it imports daemon.js.
await build({
  entryPoints: [join(root, "apps/daemon/src/bootstrap.ts")],
  outfile: join(outdir, "main.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  plugins: [{ name: "daemon-entry", setup(build) { build.onResolve({ filter: /^\.\/main\.js$/ }, () => ({ path: "./daemon.js", external: true })); } }],
});
await build({
  entryPoints: [join(root, "apps/daemon/src/main.ts")],
  outfile: join(outdir, "daemon.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  plugins: [{
    name: "embed-shared-ui",
    setup(build) {
      build.onLoad({ filter: /ui-assets\.generated\.ts$/ }, () => {
        const source = join(root, "apps/desktop/src");
        const assets = Object.fromEntries(uiFiles.map((name) => [name, readFileSync(join(source, name), "utf8")]));
        return { contents: `export const uiAssets = Object.freeze(${JSON.stringify(assets)});`, loader: "js" };
      });
    },
  }],
});
