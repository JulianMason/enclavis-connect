import { verifiedPinnedSources } from "./public-source-lib.mjs";

const sources = verifiedPinnedSources();
console.log(`verified ${sources.length} public source checkouts`);
for (const source of sources) console.log(`${source.name}: ${source.commit} ${source.license_path} sha256=${source.license_digest}`);
