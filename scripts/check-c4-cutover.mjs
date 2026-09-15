import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const roots = [join(root, "packages"), join(root, "apps")];
const files = [];
const excludedDirectories = new Set(["node_modules", "dist", "target"]);
const visit = (path) => { for (const name of readdirSync(path)) { if (excludedDirectories.has(name)) continue; const candidate = join(path, name); const stat = statSync(candidate); if (stat.isDirectory()) visit(candidate); else if (/\.(?:ts|js|mjs|cjs|rs|json)$/.test(name)) files.push(candidate); } };
for (const path of roots) visit(path);
const forbidden = [/Clavis_Prod/, /(?:from\s+|import\()\s*["'](?:@clavis\/|clavis(?:\/|["'])|[^"']+\/clavis(?:\/|["']))/i, /@clavis\//i, /private\s+(?:npm\s+)?registry/i, /(?:gateway|ual)[-_](?:client|facade)/i];
const failures = files.flatMap((path) => { const content = readFileSync(path, "utf8"); return forbidden.flatMap((pattern) => pattern.test(content) ? [`${relative(root, path)} matched ${pattern}`] : []); });
if (failures.length !== 0) throw new Error(`C4 cutover source/import guard failed:\n${failures.join("\n")}`);
process.stdout.write(`${JSON.stringify({ schema: "C4CutoverSourceGuardV1", status: "pass", scannedFiles: files.length })}\n`);
