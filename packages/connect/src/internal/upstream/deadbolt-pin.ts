import { DEADBOLT_BINARY_SHA256S } from "../../contracts/logins.js";
import { parseStdioSource } from "./stdio-source.js";

const file = (target: string, sha256: string) => ({ url: `https://anoma.ly/release/deadbolt/files/${sha256}/deadbolt-0.0.0-dev-323-${target}.tar.gz`, sha256, binarySha256: DEADBOLT_BINARY_SHA256S[target as keyof typeof DEADBOLT_BINARY_SHA256S] });
const files: Readonly<Record<string, ReturnType<typeof file>>> = {
  "darwin-arm64": file("darwin-arm64", "fb8cd83a2bd6f9a6c2b108f798261b0d08dbd64d3153eec003976ece8470d8df"),
  "darwin-x64": file("darwin-x64", "c4c3bec4dc25e5c2374ded874c74c3afdee93a05e8ac60b1c2c53bcf2ab64d80"),
  "linux-x64": file("linux-x64", "8bffe644e8364f94196435fb16f4272e960e40961e44dcdf972c911297573697"),
  "linux-arm64": file("linux-arm64", "3bc351e99cc2c382678a14364ef10cb0b5cc98541a66136bcb0d6668f50dbe7b"),
};

/**
 * Deadbolt (anomalyco/deadbolt, MIT), pinned at commit
 * 50538b3f231e82660992116ed8b6b1c2b09b1125, build 0.0.0-dev-323, as in
 * sources/upstream-pins.json. Connect fetches the one file for this machine at
 * setup and runs only the program whose digest is pinned for it. `file` is
 * undefined where no build is pinned, Windows included.
 */
export const DEADBOLT_PIN = {
  version: "0.0.0-dev-323",
  file: files[`${process.platform}-${process.arch}`] as ReturnType<typeof file> | undefined,
  binary: "deadbolt",
} as const;

/** True when a connection source runs the pinned Deadbolt program. */
export const isDeadboltSource = (source: string): boolean => (Object.values(DEADBOLT_BINARY_SHA256S) as readonly string[]).includes(parseStdioSource(source)?.sha256 ?? "");
