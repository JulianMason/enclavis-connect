import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";
import { sendOutbound } from "./http-request.js";
import { fileSha256 } from "./stdio-source.js";

export interface PinnedFile { readonly url: string; readonly sha256: string; readonly binarySha256: string }

/**
 * Puts one pinned release program at `program`, inside `root`. The archive
 * and the program it holds must each match their pinned digest, or nothing
 * is kept. A program already there with the pinned digest is used as it is.
 */
export const fetchPinnedProgram = async (pin: PinnedFile, binary: string, root: string, program: string): Promise<void> => {
  if (await fileSha256(program).catch(() => undefined) === pin.binarySha256) return;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const archive = join(root, `${binary}.tgz`);
  const unpacked = join(root, "unpacked");
  const sha = createHash("sha256");
  const file = createWriteStream(archive, { mode: 0o600 });
  let status = 0;
  try {
    await sendOutbound({ url: pin.url, method: "GET", timeoutMs: 30_000, overallTimeoutMs: 10 * 60_000, maximumBytes: 64 * 1024 ** 2, incremental: {
      head: (code) => { status = code; },
      chunk: (bytes) => { if (status < 200 || status > 299) return true; sha.update(bytes); return file.write(bytes); },
      drain: async () => { await once(file, "drain"); },
    } });
  } finally { file.end(); await once(file, "close"); }
  try {
    if (status < 200 || status > 299) throw new Error("download_failed");
    if (sha.digest("hex") !== pin.sha256) throw new Error("checksum_mismatch");
    await mkdir(unpacked, { recursive: true });
    await promisify(execFile)("/usr/bin/tar", ["-xzf", archive, "-C", unpacked, binary]);
    const extracted = join(unpacked, binary);
    if (await fileSha256(extracted) !== pin.binarySha256) throw new Error("checksum_mismatch");
    await chmod(extracted, 0o755);
    await rename(extracted, program);
  } finally {
    await rm(archive, { force: true });
    await rm(unpacked, { recursive: true, force: true });
  }
};
