import { DEADBOLT_BINARY_SHA256S } from "../../contracts/logins.js";

const file = (target: string, sha256: string) => ({ url: `https://anoma.ly/release/deadbolt/files/${sha256}/deadbolt-0.0.0-dev-369-${target}.tar.gz`, sha256, binarySha256: DEADBOLT_BINARY_SHA256S[target as keyof typeof DEADBOLT_BINARY_SHA256S] });
const files: Readonly<Record<string, ReturnType<typeof file>>> = {
  "darwin-arm64": file("darwin-arm64", "cf9b4c9ef393e7836ab5f3025d5c5b1ed9a1001670b7ff538f86ca652febb74e"),
  "darwin-x64": file("darwin-x64", "0ed2255923ad01ab139556ed56796d2a04755f24b0cf702982ec950c138d660c"),
  "linux-x64": file("linux-x64", "235b5ef393fb25229dc325fef90191e235d876377d99168d145d0896996ae069"),
  "linux-arm64": file("linux-arm64", "14889758d4037bdd12cd3f73a4dd9b2b7057ea0e56b96504fcea745d0a1a38dd"),
};

/**
 * Deadbolt (anomalyco/deadbolt, MIT), pinned at commit
 * c67d347fd0fee728a179563f541003cfe674fce7, build 0.0.0-dev-369, as in
 * sources/upstream-pins.json. Connect fetches the one file for this machine at
 * setup and runs only the program whose digest is pinned for it. `file` is
 * undefined where no build is pinned, Windows included.
 */
export const DEADBOLT_PIN = {
  version: "0.0.0-dev-369",
  file: files[`${process.platform}-${process.arch}`] as ReturnType<typeof file> | undefined,
  binary: "deadbolt",
} as const;
