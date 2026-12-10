import { DEADBOLT_BINARY_SHA256S } from "../../contracts/logins.js";

const file = (target: string, sha256: string) => ({ url: `https://anoma.ly/release/deadbolt/files/${sha256}/deadbolt-0.0.0-dev-333-${target}.tar.gz`, sha256, binarySha256: DEADBOLT_BINARY_SHA256S[target as keyof typeof DEADBOLT_BINARY_SHA256S] });
const files: Readonly<Record<string, ReturnType<typeof file>>> = {
  "darwin-arm64": file("darwin-arm64", "aa7cd704d41568a88fc83c941c932bc15aac3778671348691eed121890180ff1"),
  "darwin-x64": file("darwin-x64", "1e516aaa8ef4b24b35cfc97245e738d0f9db1d502fcd8ceb68b31d5fefa6afda"),
  "linux-x64": file("linux-x64", "6677d7549628c1982dcb4700104541c53507c1cdc9967900acf24ff3d77acce2"),
  "linux-arm64": file("linux-arm64", "8eac1732500dca2a088da7cdb9328630fc323b73e8f19483cef55b603aff4d0b"),
};

/**
 * Deadbolt (anomalyco/deadbolt, MIT), pinned at commit
 * 5e5331b18e5e17b300a25b21e5abe63a40244ead, build 0.0.0-dev-333, as in
 * sources/upstream-pins.json. Connect fetches the one file for this machine at
 * setup and runs only the program whose digest is pinned for it. `file` is
 * undefined where no build is pinned, Windows included.
 */
export const DEADBOLT_PIN = {
  version: "0.0.0-dev-333",
  file: files[`${process.platform}-${process.arch}`] as ReturnType<typeof file> | undefined,
  binary: "deadbolt",
} as const;
