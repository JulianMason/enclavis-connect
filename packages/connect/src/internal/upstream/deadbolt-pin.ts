import { DEADBOLT_BINARY_SHA256S } from "../../contracts/logins.js";

const file = (target: string, sha256: string) => ({ url: `https://anoma.ly/release/deadbolt/files/${sha256}/deadbolt-0.0.0-dev-367-${target}.tar.gz`, sha256, binarySha256: DEADBOLT_BINARY_SHA256S[target as keyof typeof DEADBOLT_BINARY_SHA256S] });
const files: Readonly<Record<string, ReturnType<typeof file>>> = {
  "darwin-arm64": file("darwin-arm64", "f0d732f7e57f3e45d9ce7519f4de6ff3c23e7ab7970f151e626541d247c65ba6"),
  "darwin-x64": file("darwin-x64", "9da1819c0704c2007344b1814a7bbc0b9a3176f2c5538e097d440b3a52063222"),
  "linux-x64": file("linux-x64", "9e41a942e999fb5e45898fe4ce5b334f31325bbaeb8c316214b862c78e1aa564"),
  "linux-arm64": file("linux-arm64", "2437a2b65882a1e7ac0c68c2f1ef22f2f27a575af7a77dc628e47910b516198e"),
};

/**
 * Deadbolt (anomalyco/deadbolt, MIT), pinned at commit
 * 6468da0f1bde63fb3817a2ec916fce17b47598a5, build 0.0.0-dev-367, as in
 * sources/upstream-pins.json. Connect fetches the one file for this machine at
 * setup and runs only the program whose digest is pinned for it. `file` is
 * undefined where no build is pinned, Windows included.
 */
export const DEADBOLT_PIN = {
  version: "0.0.0-dev-367",
  file: files[`${process.platform}-${process.arch}`] as ReturnType<typeof file> | undefined,
  binary: "deadbolt",
} as const;
