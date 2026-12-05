import { fileURLToPath } from "node:url";
import { verifiedPinnedSources } from "./public-source-lib.mjs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const root = fileURLToPath(new URL("..", import.meta.url));

const sources = verifiedPinnedSources();
console.log(`verified ${sources.length} public source checkouts`);
for (const source of sources) console.log(`${source.name}: ${source.commit} ${source.license_path} sha256=${source.license_digest}`);
execFileSync(process.execPath, [join(root, "scripts/verify-node-runtime.mjs")], { cwd: root, stdio: "inherit" });
