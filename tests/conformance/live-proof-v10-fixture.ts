import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { passMeasurementV9 } from "./live-proof-v9-fixture";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export const makeCurrentV10RichPass = (makeCurrentRichPass: () => { bundle: string }) => {
  const fixture = makeCurrentRichPass();
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const measurement = passMeasurementV9(() => manifest.resource_measurement);
  manifest.schema = "LiveProofV10";
  delete manifest.resource_measurement;
  const npxPath = join(fixture.bundle, "evidence/npx-real-browser-open.json");
  const npx = JSON.parse(readFileSync(npxPath, "utf8"));
  delete npx.default_browser_open_suppressed;
  delete npx.loopback_url_returned;
  delete npx.browser_observer;
  npx.schema = "NpxRealBrowserOpenSmokeV2";
  writeFileSync(npxPath, `${JSON.stringify(npx)}\n`);
  writeFileSync(join(fixture.bundle, "evidence/resource-measurement.json"), `${JSON.stringify(measurement)}\n`);
  const acceptancePath = join(fixture.bundle, "evidence/acceptance-observations.json");
  const acceptance = JSON.parse(readFileSync(acceptancePath, "utf8"));
  acceptance.listener_observations.initial = { ...acceptance.listener_observations.initial, ...measurement.network };
  manifest.acceptance_observations = acceptance;
  writeFileSync(acceptancePath, `${JSON.stringify(acceptance)}\n`);
  manifest.evidence_files = manifest.evidence_files.map((entry: { path: string }) => ({ ...entry, sha256: sha(readFileSync(join(fixture.bundle, entry.path))) }));
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return fixture;
};
