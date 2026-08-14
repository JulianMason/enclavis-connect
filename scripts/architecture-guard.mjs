import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const failures = [];
const files = [];
const walk = (directory) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (["node_modules", ".git", "dist", "target"].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    else files.push(path);
  }
};
walk(root);
for (const path of files) {
  const rel = relative(root, path);
  if (rel.startsWith("artifacts/")) continue;
  if (!/\.(ts|js|json|rs|toml|md|html|css|yml|yaml)$/.test(path)) continue;
  const lineCount = readFileSync(path, "utf8").split("\n").length;
  if (lineCount > 800 && !path.endsWith("docs/PLAN.md") && !path.endsWith("pnpm-lock.yaml")) failures.push(`${relative(root, path)} exceeds roughly 800 lines`);
  const content = readFileSync(path, "utf8");
  if (rel === "scripts/architecture-guard.mjs") continue;
  if (rel !== "packages/connect/src/internal/composition/compose.ts" && /composeProductionHost\s*=|function composeProductionHost/.test(content)) failures.push(`${rel}: second composition root`);
  if (!rel.startsWith("packages/connect/src/") && !rel.startsWith("tests/") && /from ["'][^"']*\/internal\//.test(content)) failures.push(`${rel}: internal import crosses package boundary`);
  if (!rel.startsWith("packages/connect/src/internal/persistence/") && /new DatabaseSync|CREATE TABLE/i.test(content)) failures.push(`${rel}: durable database ownership outside persistence seam`);
  if (/from ["']@enclavis\/connect\/(connections|catalogue|agent-access)/.test(content)) failures.push(`${rel}: host imports product implementation directly`);
  if (/Clavis|Gateway|UAL|private package registry/.test(content) && !rel.startsWith("docs/") && !rel.startsWith("sources/")) failures.push(`${rel}: private/legacy dependency vocabulary in implementation`);
}
const packages = readdirSync(join(root, "packages"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
if (packages.length !== 1 || packages[0] !== "connect") failures.push(`packages must contain exactly connect, found ${packages.join(", ")}`);
const packageJson = JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8"));
if (Object.keys(packageJson.exports).some((key) => key.includes("internal"))) failures.push("public export map exposes internal/*");
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log(`architecture guard clean: ${files.length} files`);
