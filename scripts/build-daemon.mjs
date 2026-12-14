import { fileURLToPath } from "node:url";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const outdir = process.env.ENCLAVIS_CONNECT_DAEMON_OUTDIR ?? join(root, "apps/daemon/dist");
const webDist = join(root, "apps/web/dist");
rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });
const contentTypes = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".ico": "image/x-icon", ".webp": "image/webp", ".gif": "image/gif", ".woff": "font/woff",
  ".woff2": "font/woff2", ".otf": "font/otf", ".txt": "text/plain; charset=utf-8",
};
const webFiles = (directory, prefix = "") => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
  const path = join(directory, entry.name);
  return entry.isDirectory() ? webFiles(path, relative) : entry.isFile() ? [[relative, path]] : [];
});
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
// A release build fixes its updater key and address here, so the environment cannot change them later.
const releaseUpdate = process.env.ENCLAVIS_RELEASE_MODE === "production" ? (() => {
  const settings = { manifestUrl: process.env.ENCLAVIS_UPDATER_MANIFEST_URL, publicKey: process.env.ENCLAVIS_UPDATER_PUBLIC_KEY };
  const missing = Object.entries(settings).filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) throw new Error(`a production daemon build needs its updater settings: ${missing.join(", ")}`);
  if (!settings.manifestUrl.startsWith("https://")) throw new Error("a production daemon build needs an HTTPS update address");
  return settings;
})() : undefined;
await build({
  entryPoints: [join(root, "apps/daemon/src/main.ts")],
  define: {
    "process.env.ENCLAVIS_CONNECT_RELEASE_UPDATE": releaseUpdate === undefined ? "undefined" : JSON.stringify(JSON.stringify(releaseUpdate)),
    "process.env.ENCLAVIS_CONNECT_DOCTOR_SKILL": JSON.stringify(readFileSync(join(root, "packages/connect/skills/connect-doctor/SKILL.md"), "utf8")),
  },
  outfile: join(outdir, "daemon.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: true,
  // Bundled CommonJS dependencies such as ws call require() for Node builtins, which an ES module lacks.
  // package-daemon.mjs rebundles this file as CommonJS, where import.meta.url is empty and __filename exists.
  banner: { js: 'import { createRequire as createDaemonRequire } from "node:module"; const require = createDaemonRequire(import.meta.url || __filename);' },
  plugins: [{
    name: "embed-shared-ui",
    setup(build) {
      build.onLoad({ filter: /ui-assets\.generated\.ts$/ }, () => {
        if (!readdirSync(webDist, { withFileTypes: true }).length) throw new Error("apps/web/dist is empty; build the shared web UI before embedding it");
        const assets = Object.fromEntries(webFiles(webDist).filter(([name]) => !name.endsWith(".map")).map(([name, path]) => [name, {
          body: readFileSync(path).toString("base64"),
          contentType: contentTypes[extname(name).toLowerCase()] ?? "application/octet-stream",
        }]));
        return { contents: `export const uiAssets = Object.freeze(${JSON.stringify(assets)});`, loader: "js" };
      });
    },
  }],
});
