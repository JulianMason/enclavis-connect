import { DEADBOLT_BINARY_SHA256S } from "../../contracts/logins.js";

const file = (target: string, sha256: string) => ({ url: `https://anoma.ly/release/deadbolt/files/${sha256}/deadbolt-0.0.0-dev-352-${target}.tar.gz`, sha256, binarySha256: DEADBOLT_BINARY_SHA256S[target as keyof typeof DEADBOLT_BINARY_SHA256S] });
const files: Readonly<Record<string, ReturnType<typeof file>>> = {
  "darwin-arm64": file("darwin-arm64", "b00f7a3cb57b1649829cbe99dbfab1488f442e438f9322394a3399f0fe6de127"),
  "darwin-x64": file("darwin-x64", "a94b10d12e7ac772a4129e707bfad29b957291f60a5bb640221d3c824b5311bf"),
  "linux-x64": file("linux-x64", "2400c4d55130e5365bb7c2d83f60649d44b438c77d3649582cfbf4343a2420ff"),
  "linux-arm64": file("linux-arm64", "3a337a1fe55c1c38d7b224d7d7c7e5f276a4c534e34563d5f06681340b2182d4"),
};

/**
 * Deadbolt (anomalyco/deadbolt, MIT), pinned at commit
 * d337f66cd5df674649696e03019c81b0c0a4b5c4, build 0.0.0-dev-352, as in
 * sources/upstream-pins.json. Connect fetches the one file for this machine at
 * setup and runs only the program whose digest is pinned for it. `file` is
 * undefined where no build is pinned, Windows included.
 */
export const DEADBOLT_PIN = {
  version: "0.0.0-dev-352",
  file: files[`${process.platform}-${process.arch}`] as ReturnType<typeof file> | undefined,
  binary: "deadbolt",
} as const;
