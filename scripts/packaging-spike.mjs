import { arch, platform, release } from "node:os";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const report = {
  schema: "DaemonPackagingSpikeV1",
  evaluated_at: "2026-08-14",
  platform: { platform: platform(), architecture: arch(), os_release: release() },
  supported_macos: { minimum: "14.0", architectures: ["arm64"] },
  candidates: [
    { name: "Node SEA", self_contained: true, system_runtime: false, sqlite: "node:sqlite", credential_adapter: "internal OS adapter", signing_path: "macOS codesign/notarization", selected: true },
    { name: "Tauri + Node sidecar", self_contained: true, system_runtime: false, sqlite: "sidecar-owned", credential_adapter: "sidecar-owned", signing_path: "two artifacts plus Tauri bundle", selected: false },
    { name: "Deno compile", self_contained: true, system_runtime: false, sqlite: "additional runtime dependency", credential_adapter: "additional adapter", signing_path: "macOS codesign/notarization", selected: false },
  ],
  decision: "Node SEA is the simplest C0 candidate: one bundled daemon executable, built-in Node SQLite, one signing target, and no separately installed runtime.",
  loser_implementations_present: false,
};
writeFileSync(join(root, "artifacts/packaging-spike.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
