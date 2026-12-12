import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifiedPinnedSources } from "./public-source-lib.mjs";

const root = new URL("..", import.meta.url).pathname;
const runtime = JSON.parse(readFileSync(join(root, "sources/runtime-pins.json"), "utf8")).node;
const rustInventoryPath = join(root, "docs/source/tauri-rust-license-inventory.json");
const rustInventory = readFileSync(rustInventoryPath, "utf8");
const phoneUpstream = JSON.parse(readFileSync(join(root, "vendor/opencode/UPSTREAM.json"), "utf8"));
const output = {
  schema: "SourceProvenanceV1",
  generated_at: "2026-08-14",
  sources: [...verifiedPinnedSources().map(({ checkout: _checkout, ...source }) => source), { name: "OpenCode Code Mode (Conductor interpreter source)", license: "MIT", repository: "https://github.com/anomalyco/opencode", source_url: "https://registry.npmjs.org/@opencode-ai/codemode/-/codemode-1.18.4.tgz", version: "1.18.4", commit: "8bcc24514288140e4a0fdad56cacba287c83e247", source_subdirectory: "packages/codemode", license_path: "LICENSE", license_digest: "625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b", package_sha256: "e4f00a47462304eb085d324c71b23cd7f6bbf2a7109e74520e59222f1b826d43" }, { name: "Node.js bundled SEA runtime", license: "Node.js MIT plus bundled third-party notices", repository: "https://github.com/nodejs/node", source_url: runtime.url, version: runtime.version, source_commit: null, source_subdirectory: null, license_path: runtime.license_path, license_digest: runtime.license_sha256, distribution_sha256: runtime.sha256, bundled: true }, { name: "cmdk (the window's search list)", license: "MIT", repository: "https://github.com/pacocoursey/cmdk", source_url: "https://registry.npmjs.org/cmdk/-/cmdk-1.1.1.tgz", version: "1.1.1", source_commit: null, source_subdirectory: null, license_path: "LICENSE.md", license_digest: "b5acfd21b3b61508365224c40ec1b03ec71091248baaf989d4be916551e7d532", distribution_sha256: "1a9be8e8b0807338445b4225c295cfcd768bb0a414e3fa317e7407ca39133c53", bundled: true }, { name: "sonner (the window's toasts)", license: "MIT", repository: "https://github.com/emilkowalski/sonner", source_url: "https://registry.npmjs.org/sonner/-/sonner-2.0.8.tgz", version: "2.0.8", source_commit: null, source_subdirectory: null, license_path: "LICENSE.md", license_digest: "da9201378c36ffd81f51ad0b305f3f0981e90bc558789210ad65d1161eec3b7d", distribution_sha256: "2912794445b636e4b9ac2343c498b1c3e10c3a17b3d52b1dc6eb5e49b4900279", bundled: true }, { name: "uqr (the window's phone pairing QR code)", license: "MIT", repository: "https://github.com/unjs/uqr", source_url: "https://registry.npmjs.org/uqr/-/uqr-0.1.3.tgz", version: "0.1.3", source_commit: null, source_subdirectory: null, license_path: "LICENSE", license_digest: "b39d50e24727f341a0ebdb2ab040c57efaf4076a8ad5b1d0c8c45beb975b4571", distribution_sha256: "5636ef70bfb9f2685d885a4c0fbfe53fec9d6e8346361bd3f149146f1a9ec1af", bundled: true }],
};
writeFileSync(join(root, "docs/source/provenance.json"), `${JSON.stringify(output, null, 2)}\n`);
const notices = [
  "Enclavis Connect source and original implementation: MIT (Julian Mason, 2026).",
  "",
  "Reference and conformance sources reviewed; their source code is not copied or bundled in C0:",
  ...output.sources.filter((source) => !source.bundled).map((source) => `- ${source.name}: ${source.license}; ${source.repository}; commit ${source.commit}${source.source_subdirectory ? `; source ${source.source_subdirectory}` : ""}; ${source.license_path} sha256=${source.license_digest}.`),
  "",
  "Rules ported from a reference source, with its MIT notice kept in each source file:",
  "- Executor (Copyright (c) 2026 Rhys Sullivan): the tool scope rule (packages/connect/src/internal/persistence/tool-scope-store.ts) and the credential handle, egress and redaction rules (packages/connect/src/internal/upstream/credential-egress.ts).",
  "",
  "Bundled runtime code:",
  ...output.sources.filter((source) => source.bundled).map((source) => `- ${source.name}: ${source.repository}; ${source.source_url}; distribution sha256=${source.distribution_sha256}; ${source.license_path} sha256=${source.license_digest}.`),
  "",
  `Tauri/Rust dependency licence inventory and bundled texts: docs/source/tauri-rust-license-inventory.json sha256=${createHash("sha256").update(rustInventory).digest("hex")}; distribution path resources/licenses/.`,
  "Each SEA distribution also includes the exact verified Node runtime LICENSE as NODE_RUNTIME_LICENSE. The Enclavis MIT license is shipped as LICENSE.",
  "",
  "Apache-2.0 sources remain metadata/conformance references in C0 and are not included as dependencies.",
  "",
  "The phone app (apps/phone):",
  `- It is built from the OpenCode web app, vendored in vendor/opencode: ${phoneUpstream.license}; ${phoneUpstream.repository}; tag ${phoneUpstream.tag}; commit ${phoneUpstream.commit}; LICENSE sha256=${createHash("sha256").update(readFileSync(join(root, "vendor/opencode/LICENSE"))).digest("hex")}. Our changes are the numbered patches in apps/phone/patches. OpenCode is a trademark of its owners; Enclavis Connect is not OpenCode.`,
  "- The build bundles what the OpenCode web app bundles, among them @pierre/diffs (Apache-2.0, with its NOTICE), and its fonts and Nerd Fonts glyphs (SIL Open Font License 1.1, MIT and others; texts in vendor/opencode/packages/app/src/settings/about/notices).",
  "- Each phone app build ships these licence texts as THIRD_PARTY_NOTICES.txt beside the app, and the app's About page lists them.",
  "",
].join("\n");
writeFileSync(join(root, "THIRD_PARTY_NOTICES"), notices);
writeFileSync(join(root, "packages/connect/THIRD_PARTY_NOTICES"), notices);
writeFileSync(join(root, "apps/desktop/src-tauri/THIRD_PARTY_NOTICES"), notices);
