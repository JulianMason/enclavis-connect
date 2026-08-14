import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const roots = ["packages", "apps", "scripts"];
const blocked = [/Clavis_Prod/, /private registry/, /BEGIN (RSA|EC|OPENSSH) PRIVATE KEY/, /sk-[A-Za-z0-9]{16,}/, /access_token\s*[:=]/i, /refresh_token\s*[:=]/i];
const files = [];
const walk = (directory) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (["node_modules", "dist", "target", "artifacts", ".cache", "gen"].includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.(ts|js|json|rs|toml|html|css)$/.test(entry.name)) files.push(path);
  }
};
for (const directory of roots) walk(join(root, directory));
const failures = [];
for (const path of files) {
  const content = readFileSync(path, "utf8");
  if (path.endsWith("scripts/source-scan.mjs")) continue;
  for (const pattern of blocked) if (pattern.test(content)) failures.push(`${path}: ${pattern}`);
}
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log(`source scan clean: ${files.length} files`);
