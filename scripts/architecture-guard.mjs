import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { z } from "zod";

const root = resolve(process.argv[2] ?? new URL("..", import.meta.url).pathname);
const failures = [];
const files = [];
const sourceRoots = ["packages", "apps", "scripts", "tests"];
const generatedDirectories = new Set(["node_modules", ".git", "dist", "target", "artifacts", ".cache", "gen", "vendor"]);
const sourceExtensions = /\.(ts|js|json|rs|toml|html|css|yml|yaml|mjs)$/;
const browserOpenSuppressionName = "ENCLAVIS_CONNECT_" + "NO_BROWSER";
const foldStaticLiteralExpressions = (content) => {
  let folded = content;
  let previous;
  do {
    previous = folded;
    folded = folded.replace(/\[\s*((?:"(?:\\.|[^"\\])*"\s*,\s*)*"(?:\\.|[^"\\])*")\s*\]\s*\.join\(\s*""\s*\)/g, (_, values) => JSON.stringify((values.match(/"(?:\\.|[^"\\])*"/g) ?? []).map((value) => JSON.parse(value)).join("")));
    folded = folded.replace(/"((?:\\.|[^"\\])*)"\s*\+\s*"((?:\\.|[^"\\])*)"/g, (_, left, right) => JSON.stringify(JSON.parse(`"${left}"`) + JSON.parse(`"${right}"`)));
  } while (folded !== previous);
  return folded;
};
const walk = (directory) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (generatedDirectories.has(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (sourceExtensions.test(entry.name)) files.push(path);
  }
};
for (const directory of sourceRoots) if (readdirSync(root, { withFileTypes: true }).some((entry) => entry.name === directory)) walk(join(root, directory));
const rel = (path) => relative(root, path);
const sourceFiles = files.map((path) => ({ path, rel: rel(path), content: foldStaticLiteralExpressions(readFileSync(path, "utf8")) }));
for (const file of sourceFiles) {
  if (file.rel === "tests/conformance/guards.test.ts") continue;
  if (file.rel === "scripts/architecture-guard.mjs") continue;
  if (file.content.includes(browserOpenSuppressionName)) failures.push(`browser-open suppression is forbidden: ${browserOpenSuppressionName}`);
}
const lifecycleOwners = sourceFiles.filter(({ rel: path, content }) => path.startsWith("apps/") && /launchctl|LaunchAgent|plist_for|plist\(/i.test(content));
if (lifecycleOwners.length !== 1 || lifecycleOwners[0]?.rel !== "apps/daemon/src/lifecycle.ts") failures.push(`expected exactly one production lifecycle owner at apps/daemon/src/lifecycle.ts; found ${lifecycleOwners.map((file) => file.rel).join(", ") || "none"}`);
const compositionFiles = sourceFiles.filter(({ rel: path, content }) => path !== "tests/conformance/guards.test.ts" && /export const composeProductionHost\s*=/.test(content));
// The tests allowed to reach a private seam, named once so the exception stays
// visible. Each one is about a rule that lives inside the seam and has no public
// surface: composition, host lifecycle ownership, and the outbound check that
// decides whether a model connection is real.
const seamTests = ["tests/conformance/composition.test.ts", "tests/conformance/lifecycle-ownership.test.ts", "tests/conformance/upstream-probe.test.ts", "tests/conformance/mcp-client.test.ts", "tests/conformance/agent-endpoint.test.ts", "tests/conformance/agent-endpoint-admission.test.ts", "tests/conformance/mcp-catalogue-surface.test.ts", "tests/conformance/catalogue-pagination.test.ts", "tests/conformance/tool-invocation.test.ts",
  "tests/conformance/agent-egress.test.ts", "tests/conformance/agent-attachment.test.ts", "tests/conformance/agent-attachment-terminal.test.ts", "tests/conformance/canary-tool.test.ts", "tests/conformance/codex-adapter.test.ts", "tests/conformance/claude-adapter.test.ts", "tests/conformance/pi-adapter.test.ts", "tests/conformance/opencode-adapter.test.ts", "tests/conformance/hermes-adapter.test.ts", "tests/conformance/openclaw-adapter.test.ts", "tests/conformance/code-mode.test.ts", "tests/conformance/tool-policy.test.ts", "tests/conformance/agent-commands.test.ts", "tests/conformance/invocation-commands.test.ts", "tests/conformance/mcp-app.test.ts", "tests/conformance/connection-lifecycle.test.ts", "tests/conformance/openapi-adapter.test.ts", "tests/conformance/graphql-adapter.test.ts", "tests/conformance/google-discovery-adapter.test.ts", "tests/conformance/custom-manifest-adapter.test.ts", "tests/conformance/website-adapter.test.ts", "tests/conformance/oauth-operations.test.ts", "tests/conformance/oauth-callback-server.test.ts", "tests/conformance/model-contract.test.ts", "tests/conformance/agent-launch-environment.test.ts", "tests/conformance/droid-adapter.test.ts", "tests/conformance/executor-package-normalizer.test.ts", "tests/conformance/external-package-descriptor.test.ts", "tests/conformance/grok-adapter.test.ts", "tests/conformance/kilo-adapter.test.ts", "tests/conformance/kimi-adapter.test.ts", "tests/conformance/package-commands.test.ts", "tests/conformance/package-mcp-journey.test.ts", "tests/conformance/package-projection-seam.test.ts", "tests/conformance/package-recipe-commands.test.ts", "tests/conformance/packages.test.ts", "tests/conformance/support/package-agent-access.ts", "tests/conformance/claude-plugin-normalizer.test.ts",
  // These conformance tests intentionally prove private decoder, adapter,
  // OAuth recovery/exchange, and UI packaging seams that have no public API.
  "tests/conformance/connection-commands.test.ts", "tests/conformance/cursor-adapter.test.ts", "tests/conformance/deepseek-harness-adapter.test.ts", "tests/conformance/model-oauth-recovery.test.ts", "tests/conformance/model-attempt-format-upgrade.test.ts", "tests/conformance/oauth-http-exchange.test.ts", "tests/conformance/ui-assets.test.ts", "tests/conformance/host-lifecycle-actions.test.ts"];
const c2SeamTests = new Set(["tests/conformance/composition-executable-candidates.test.ts", "tests/conformance/executable-integration-credential-bridge.test.ts", "tests/conformance/package-execution-host.test.ts", "tests/conformance/package-migrations.test.ts"]);
if (compositionFiles.length !== 1 || compositionFiles[0].rel !== "packages/connect/src/internal/composition/compose.ts") failures.push(`expected exactly one composition definition at packages/connect/src/internal/composition/compose.ts; found ${compositionFiles.map((file) => file.rel).join(", ") || "none"}`);
for (const file of sourceFiles) {
  if (file.rel === "tests/conformance/guards.test.ts") continue;
  // C2 adds four durable owner modules. Keep each source file below one
  // thousand lines so a cohesive deep implementation remains navigable; a
  // new oversize module still fails before it becomes an unreviewable blob.
  if (file.content.split("\n").length > 1_000 && !file.rel.endsWith("scripts/architecture-guard.mjs")) failures.push(`${file.rel} exceeds the 1,000-line source limit`);
  if (file.rel === "scripts/architecture-guard.mjs") continue;
  if (/launchctl|LaunchAgent|launchAgent|plist_for|plist\(/i.test(file.content) && !file.rel.startsWith("apps/daemon/src/lifecycle.ts") && !file.rel.startsWith("scripts/host-lifecycle-smoke.mjs") && file.rel !== "tests/conformance/daemon-render.test.ts") failures.push(`${file.rel}: host lifecycle ownership must remain in the packaged daemon lifecycle module`);
  if (file.rel === "apps/desktop/src-tauri/src/lib.rs" && /launchctl|LaunchAgent|plist/i.test(file.content)) failures.push(`${file.rel}: Desktop duplicates daemon lifecycle ownership`);
  if (["packages/connect/src/cli.ts", "packages/connect/src/internal/cli/owner-command.ts"].includes(file.rel) && /launchctl|LaunchAgent|plist/i.test(file.content)) failures.push(`${file.rel}: CLI duplicates daemon lifecycle ownership`);
  if (/composeProductionHost\s*=|function composeProductionHost/.test(file.content) && file.rel !== "packages/connect/src/internal/composition/compose.ts") failures.push(`${file.rel}: second composition root`);
  if (/new DatabaseSync|CREATE TABLE|connect_metadata/i.test(file.content) && file.rel.startsWith("packages/connect/src/") && !file.rel.startsWith("packages/connect/src/internal/persistence/") && file.rel !== "packages/connect/src/internal/lifecycle/owner-lock.ts") failures.push(`${file.rel}: durable database ownership or unplanned table outside persistence seam`);
  // The release statement is a build-only script that reuses the product's
  // canonical JSON encoder; it is not a product entrypoint.
  if (/from ["'][^"']*\/internal\//.test(file.content) && !file.rel.startsWith("packages/connect/src/") && file.rel !== "apps/daemon/src/main.ts" && file.rel !== "apps/daemon/src/lifecycle.ts" && file.rel !== "apps/daemon/src/runtime-files.ts" && file.rel !== "scripts/release-statement.mjs" && file.rel !== "scripts/public-fetch.mjs" && file.rel !== "scripts/generate-control-openapi.mjs" && !seamTests.includes(file.rel) && !c2SeamTests.has(file.rel)) failures.push(`${file.rel}: internal import crosses the private composition boundary`);
  if (/from ["']@enclavis\/connect\/(connections|catalogue|agent-access)/.test(file.content) && file.rel.startsWith("apps/")) failures.push(`${file.rel}: host imports product implementation directly`);
  if (/Clavis|(?<!(?:AI|API) )Gateway|\bUAL\b|private package registry/.test(file.content) && !file.rel.startsWith("scripts/source") && !file.rel.startsWith("tests/")) failures.push(`${file.rel}: private/legacy dependency vocabulary in implementation`);
  if (file.rel.startsWith("tests/") && !seamTests.includes(file.rel) && !c2SeamTests.has(file.rel) && (/\/src\/internal\//.test(file.content) || /empty-owner/.test(file.content) || /packages\/connect\/src\/(connections|catalogue|agent-access|packages)\//.test(file.content))) failures.push(`${file.rel}: ordinary conformance test enters a source/private seam`);
  if (file.rel.includes("/src/") && /@enclavis\/connect\/daemon|from ["'][^"']*\/daemon["']/.test(file.content) && file.rel !== "apps/daemon/src/main.ts") failures.push(`${file.rel}: daemon is a forbidden public/import surface`);
}
// Only the owner database module writes the owner database. Every other writing SQLite opener names what it opens.
const writingOpeners = new Map([
  ["packages/connect/src/internal/persistence/owner-database.ts", "the owner database"],
  ["packages/connect/src/internal/persistence/owner-database-compaction.ts", "the owner database for VACUUM, which changes no rows"],
  ["packages/connect/src/internal/persistence/built-tool-data.ts", "built tool data files"],
  ["packages/connect/src/internal/persistence/migrations.ts", "the in-memory canonical schema"],
  ["packages/connect/src/internal/lifecycle/owner-lock.ts", "the owner lock file"],
  ["apps/daemon/src/lifecycle.ts", "the lifecycle lock file"],
  ["scripts/sqlite-owner-probe.mjs", "the owner lock file"],
]);
const openerArguments = (content, from) => {
  let depth = 0;
  for (let index = from; index < content.length; index++) {
    if (content[index] === "(") depth++;
    else if (content[index] === ")" && --depth === 0) return content.slice(from, index + 1);
  }
  return content.slice(from);
};
for (const file of sourceFiles) {
  if (file.rel.startsWith("tests/") || file.rel === "scripts/architecture-guard.mjs" || writingOpeners.has(file.rel)) continue;
  for (const opener of file.content.matchAll(/new\s+(?:[\w$]+\.)?DatabaseSync\s*(?=\()/g)) {
    if (!/readOnly:\s*true\s*[,}]/.test(openerArguments(file.content, opener.index + opener[0].length).replace(/\?\s*\{\s*readOnly:\s*true\s*\}/g, ""))) failures.push(`${file.rel}: opens a writing SQLite connection; only the owner database module may write the owner database`);
  }
  if (/\bopenOwnerDatabase\s*\(/.test(file.content) && file.rel !== "packages/connect/src/internal/composition/compose.ts") failures.push(`${file.rel}: opens the owner database outside the composition root`);
}
const compositionEntrants = sourceFiles.filter(({ rel: path, content }) => path !== "scripts/architecture-guard.mjs" && path !== "tests/conformance/guards.test.ts" && /from ["'][^"']*internal\/composition\//.test(content)).map((file) => file.rel).filter((path) => path !== "packages/connect/src/internal/composition/compose.ts");
for (const entrant of compositionEntrants) if (!["apps/daemon/src/main.ts", "tests/conformance/composition.test.ts", "tests/conformance/composition-executable-candidates.test.ts"].includes(entrant)) failures.push(`${entrant}: only the daemon and dedicated composition test may enter composition`);
const packageJson = JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8"));
const allowedExports = new Set([".", "./client", "./connections", "./catalogue", "./agent-access", "./packages", "./package.json"]);
for (const key of Object.keys(packageJson.exports)) if (!allowedExports.has(key)) failures.push(`public export ${key} is outside the C2 package surface`);
for (const key of allowedExports) if (!(key in packageJson.exports)) failures.push(`required public export ${key} is missing`);
if (Object.keys(packageJson.exports).some((key) => key.includes("internal") || key === "./daemon")) failures.push("public export map exposes a forbidden internal/daemon path");
const sdkPackageJson = JSON.parse(readFileSync(join(root, "packages/connect-sdk/package.json"), "utf8"));
const sdkAllowedExports = new Set([".", "./admission", "./contracts", "./testing", "./conductor", "./package.json"]);
const sdkExportTarget = z.union([
  z.string().transform((target) => [target]),
  z.object({ import: z.string(), types: z.string() }).strict().transform(({ import: importTarget, types }) => [types, importTarget]),
]);
for (const key of Object.keys(sdkPackageJson.exports ?? {})) if (!sdkAllowedExports.has(key)) failures.push(`SDK public export ${key} is outside the current SDK package surface`);
for (const key of sdkAllowedExports) if (!(key in (sdkPackageJson.exports ?? {}))) failures.push(`required SDK public export ${key} is missing`);
for (const [key, value] of Object.entries(sdkPackageJson.exports ?? {})) {
  const decoded = sdkExportTarget.safeParse(value);
  const targets = decoded.success ? decoded.data : [];
  if (!decoded.success) failures.push(`SDK export ${key} points outside the packaged dist boundary`);
  for (const target of targets) if (key === "./package.json" ? target !== "./package.json" : !target.startsWith("./dist/") || target.includes("..") || target.includes("internal") || target.startsWith("/") || target.includes("\\")) failures.push(`SDK export ${key} points outside the packaged dist boundary`);
}
const packagesDirectory = join(root, "packages");
const packages = readdirSync(packagesDirectory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).toSorted();
if (packages.length !== 2 || packages[0] !== "connect" || packages[1] !== "connect-sdk") failures.push(`packages must contain exactly connect and connect-sdk, found ${packages.join(", ")}`);
if (sourceFiles.some(({ rel: path, content }) => path !== "scripts/architecture-guard.mjs" && /connect_metadata/.test(content))) failures.push("connect_metadata is forbidden; C0 metadata must be SQLite pragmas");
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log(`architecture guard clean: ${sourceFiles.length} source files; generated outputs excluded`);
