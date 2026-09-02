import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;
const packageRoot = join(root, "packages/connect");
const dist = join(packageRoot, "dist");
rmSync(dist, { recursive: true, force: true });
rmSync(join(packageRoot, "tsconfig.tsbuildinfo"), { force: true });
execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(packageRoot, "tsconfig.json")], { cwd: root, stdio: "inherit" });
const { oauthSubscriptionDefinition } = await import(join(packageRoot, "dist/internal/credentials/oauth-profile.js"));
const subscriptionProfiles = Object.fromEntries(["codex_subscription", "claude_subscription"].map((profile) => {
  const definition = oauthSubscriptionDefinition(profile);
  if (definition === undefined) throw new Error(`missing canonical subscription definition: ${profile}`);
  return [profile, { provider: definition.provider, endpoint: definition.modelEndpoint, oauth: { authorizationEndpoint: definition.authorizationEndpoint, tokenEndpoint: definition.tokenEndpoint, clientId: definition.publicClientId, scopes: definition.scopes.join(" "), authorizationParameters: definition.authorizationParameters } }];
}));
writeFileSync(join(root, "apps/desktop/src/oauth-public-clients.js"), `/** Public, secretless OAuth client identifiers used by curated profiles. */\nexport const oauthPublicClients = Object.freeze({ microsoftGraph: "cdd2a3c6-bda7-4fb0-9776-e210ac1aa86c" });\nexport const oauthSubscriptionProfiles = Object.freeze(${JSON.stringify(subscriptionProfiles)});\n`);
const publicDist = join(dist, "public");
mkdirSync(publicDist, { recursive: true });
rmSync(join(dist, "ui"), { recursive: true, force: true });
cpSync(join(root, "apps/desktop/src"), join(dist, "ui"), { recursive: true });
cpSync(join(packageRoot, "src/runtime/pi-connect-extension.mjs"), join(dist, "runtime", "pi-connect-extension.mjs"));
await build({ entryPoints: [join(packageRoot, "src/index.ts")], outfile: join(publicDist, "index.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true });
await build({ entryPoints: [join(packageRoot, "src/client.ts")], outfile: join(publicDist, "client.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true });
await build({ entryPoints: [join(packageRoot, "src/cli.ts")], outfile: join(publicDist, "cli.js"), bundle: true, platform: "node", format: "esm", target: "node24", sourcemap: true, banner: { js: "// #!/usr/bin/env node" } });
chmodSync(join(publicDist, "cli.js"), 0o755);
