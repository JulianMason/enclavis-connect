import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { sendOutbound } from "./http-request.js";
import { fileSha256 } from "./stdio-source.js";

export interface PinnedFile { readonly url: string; readonly sha256: string; readonly binarySha256: string }

/**
 * Saves one pinned download at `archive`, a new file, at most `maximumBytes`. Throws download_failed
 * on any answer but 2xx, and checksum_mismatch when its digest is not the pinned one.
 */
export const downloadPinned = async (pin: { readonly url: string; readonly sha256: string }, archive: string, maximumBytes: number): Promise<void> => {
  const sha = createHash("sha256");
  const file = createWriteStream(archive, { flags: "wx", mode: 0o600 });
  // Observe open and disk errors even when the network is still waiting for headers.
  const closed = finished(file).catch((error: Error) => error);
  let status = 0;
  try {
    await once(file, "open");
    await sendOutbound({ url: pin.url, method: "GET", timeoutMs: 30_000, overallTimeoutMs: 10 * 60_000, maximumBytes, incremental: {
      head: (code) => { status = code; },
      chunk: (bytes) => {
        if (file.destroyed) throw new Error("download_failed");
        if (status < 200 || status > 299) return true;
        sha.update(bytes);
        return file.write(bytes);
      },
      drain: async () => { await once(file, "drain"); },
    } });
  } finally {
    file.end();
    const error = await closed;
    if (error) throw error;
  }
  if (status < 200 || status > 299) throw new Error("download_failed");
  if (sha.digest("hex") !== pin.sha256) throw new Error("checksum_mismatch");
};

/**
 * Puts one pinned release program at `program`, inside `root`. The archive
 * and the program it holds must each match their pinned digest, or nothing
 * is kept. A program already there with the pinned digest is used as it is.
 */
export const fetchPinnedProgram = async (pin: PinnedFile, binary: string, root: string, program: string): Promise<void> => {
  if (await fileSha256(program).catch(() => undefined) === pin.binarySha256) return;
  await mkdir(root, { recursive: true, mode: 0o700 });
  // The member inside the archive may be nested (package/bin/browse).
  const unpacked = await mkdtemp(join(root, "unpack-"));
  const archive = join(unpacked, "release.tgz");
  try {
    await downloadPinned(pin, archive, 64 * 1024 ** 2);
    await promisify(execFile)("/usr/bin/tar", ["-xzf", archive, "-C", unpacked, binary]);
    const extracted = join(unpacked, binary);
    if (await fileSha256(extracted) !== pin.binarySha256) throw new Error("checksum_mismatch");
    await chmod(extracted, 0o755);
    await rename(extracted, program);
  } finally { await rm(unpacked, { recursive: true, force: true }); }
};
