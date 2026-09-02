import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;
const outdir = process.env.ENCLAVIS_CONNECT_DAEMON_OUTDIR ?? join(root, "apps/daemon/dist");
rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });
await build({
  entryPoints: [join(root, "apps/daemon/src/main.ts")],
  outfile: join(outdir, "main.js"),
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
        const quote = (name) => JSON.stringify(readFileSync(join(source, name), "utf8"));
        return { contents: `export const uiAssets = { index: ${quote("index.html")}, agentPanel: ${quote("agent-panel.js")}, app: ${quote("app.js")}, mcpAppBoundary: ${quote("mcp-app-boundary.js")}, oauthPublicClients: ${quote("oauth-public-clients.js")}, packagePanel: ${quote("package-panel.js")}, presetDirectory: ${quote("preset-directory.js")}, render: ${quote("render.js")}, styles: ${quote("styles.css")}, refreshController: ${quote("refresh-controller.js")}, toolkitPanel: ${quote("toolkit-panel.js")}, modelProviderDirectory: ${quote("model-provider-directory.js")} };`, loader: "js" };
      });
    },
  }],
});
