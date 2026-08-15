import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(process.argv[2] ?? new URL("..", import.meta.url).pathname);
const blocked = [/(?<!>)\/Users\//, /(?<!>)\/home\//, /\/var\/folders\//, /\/private\/var\/folders\//, /Clavis_Prod/, /private registry/, /BEGIN (RSA|EC|OPENSSH) PRIVATE KEY/, /sk-[A-Za-z0-9]{16,}/, /access_token\s*[:=]/i, /refresh_token\s*[:=]/i];
const userPattern = process.env.USER ? new RegExp(process.env.USER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : undefined;
const files = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean).filter((path) => /\.(ts|js|json|rs|toml|html|css|yml|yaml|mjs)$/.test(path)).map((path) => join(root, path));
const failures = [];
for (const path of files) {
  const content = readFileSync(path, "utf8");
  const relativePath = relative(root, path);
  if (relativePath === "scripts/source-scan.mjs") continue;
  const patterns = relativePath.startsWith("docs/live-proof/") && userPattern ? [...blocked, userPattern] : blocked;
  for (const pattern of patterns) { const match = content.match(pattern); if (match) failures.push(`${relativePath}: ${match[0]}`); }
}
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log(`source scan clean: ${files.length} files`);
