// Puts the SEA blob into a copy of the pinned Node with postject, for package-daemon.mjs and package-headless.mjs.
// On a Mac postject adds a NODE_SEA segment load command (72 bytes) with one section (80 bytes), and codesign
// later adds a code signature command (16 bytes). Both must fit in the gap between the load commands and the
// first section. When postject finds too small a gap, its LIEF shifts the file by a page and leaves the
// __thread_bss section behind, so dyld refuses the result ("unsupported thread-local, larger than 4GB"). When
// codesign finds too small a gap, it writes its command over the first bytes of __text. The official
// darwin-x64 Node from 24.23.0 on leaves only 128 bytes once its signature is removed; Node supports SEA on
// macOS arm64 only (Node 24 docs, Single executable applications, Platform support). So load command bytes
// that carry no runtime meaning are trimmed until both commands fit, and a base that still lacks room or a
// shifted result is refused.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const signatureCommandBytes = 16;
const neededBytes = 72 + 80 + signatureCommandBytes;
const LC_SEGMENT_64 = 0x19;
const LC_DATA_IN_CODE = 0x29;
const LC_SOURCE_VERSION = 0x2a;
const LC_BUILD_VERSION = 0x32;

const commands = (bytes) => {
  if (bytes.readUInt32LE(0) !== 0xfeedfacf) throw new Error("sea-inject: the Mac daemon base is not a thin 64 bit Mach-O executable");
  const list = [];
  for (let index = 0, at = 32; index < bytes.readUInt32LE(16); index += 1) { const size = bytes.readUInt32LE(at + 4); list.push({ cmd: bytes.readUInt32LE(at), bytes: bytes.subarray(at, at + size) }); at += size; }
  return list;
};
const firstSectionOffset = (bytes) => Math.min(...commands(bytes).filter(({ cmd }) => cmd === LC_SEGMENT_64).flatMap(({ bytes: command }) => Array.from({ length: command.readUInt32LE(64) }, (_, index) => command.readUInt32LE(72 + index * 80 + 48))).filter((offset) => offset > 0));
const headerRoom = (bytes) => firstSectionOffset(bytes) - 32 - bytes.readUInt32LE(20);

// Each trim returns the command's new bytes, or undefined to keep it as it is. In order: a 0.0 source
// version, data in code that lists no entries, and the build version's tool records, which name the linker
// version only (dyld reads the platform, minimum OS and SDK, which stay).
const trims = [
  ({ cmd, bytes }) => (cmd === LC_SOURCE_VERSION && bytes.readBigUInt64LE(8) === 0n ? Buffer.alloc(0) : undefined),
  ({ cmd, bytes }) => (cmd === LC_DATA_IN_CODE && bytes.readUInt32LE(12) === 0 ? Buffer.alloc(0) : undefined),
  ({ cmd, bytes }) => {
    if (cmd !== LC_BUILD_VERSION || bytes.readUInt32LE(20) === 0) return undefined;
    const trimmed = Buffer.from(bytes.subarray(0, 24)); trimmed.writeUInt32LE(24, 4); trimmed.writeUInt32LE(0, 20); return trimmed;
  },
];

const makeHeaderRoom = (path) => {
  const bytes = readFileSync(path);
  if (headerRoom(bytes) >= neededBytes) return;
  for (const trim of trims) {
    const kept = commands(bytes).map((command) => trim(command) ?? command.bytes).filter((command) => command.length > 0);
    const table = Buffer.concat(kept);
    bytes.fill(0, 32, 32 + bytes.readUInt32LE(20));
    table.copy(bytes, 32);
    bytes.writeUInt32LE(kept.length, 16);
    bytes.writeUInt32LE(table.length, 20);
    if (headerRoom(bytes) >= neededBytes) { writeFileSync(path, bytes); return; }
  }
  throw new Error(`sea-inject: the Node base has ${headerRoom(bytes)} bytes of Mach-O header room after trimming; the NODE_SEA segment and the code signature need ${neededBytes}. Nothing was injected.`);
};

export const injectSeaBlob = ({ root, executable, blob, macho }) => {
  if (macho) {
    try { execFileSync("codesign", ["--remove-signature", executable], { stdio: "ignore" }); } catch { /* an unsigned Node has no signature to remove */ }
    makeHeaderRoom(executable);
  }
  const before = macho ? firstSectionOffset(readFileSync(executable)) : 0;
  execFileSync(process.execPath, [join(root, "node_modules/postject/dist/cli.js"), executable, "NODE_SEA_BLOB", blob, "--sentinel-fuse", "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", ...(macho ? ["--macho-segment-name", "NODE_SEA"] : [])], { cwd: root, stdio: "inherit" });
  if (!macho) return;
  const injected = readFileSync(executable);
  if (firstSectionOffset(injected) !== before) throw new Error("sea-inject: postject shifted the Mach-O sections, which breaks thread-local storage; the daemon is refused");
  if (headerRoom(injected) < signatureCommandBytes) throw new Error("sea-inject: no Mach-O header room is left for the code signature; the daemon is refused");
};
