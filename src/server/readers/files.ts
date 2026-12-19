import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { requireData } from "../errors.js";

export function requirePrivateFile(file: { isFile(): boolean; isSymbolicLink(): boolean; nlink: bigint }) {
  requireData(file.isFile() && !file.isSymbolicLink() && file.nlink === 1n);
}

// Trusted local roots only. Check each component before traversing it, including .omega
// above a digest root. Missing directories are normal before the first publication.
export async function directoryExists(path: string): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !await directoryExists(parent)) return false;
  const entry = await lstat(path).catch(missingOnly);
  if (!entry) return false;
  requireData(entry.isDirectory() && !entry.isSymbolicLink());
  return true;
}

function missingOnly(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

/** Only fixed names selected by the store, never a client-provided filename. */
export async function readPublication(directory: string, path: string, maxBytes: number) {
  const root = resolve(directory);
  requireData(dirname(path) === root);
  if (!await directoryExists(root)) return undefined;
  const file = await lstat(path, { bigint: true }).catch(missingOnly);
  if (!file) return undefined;
  requirePrivateFile(file);
  requireData(file.size <= maxBytes);
  requireData(relative(path, await realpath(path)) === "");
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    requirePrivateFile(opened);
    requireData(opened.dev === file.dev && opened.ino === file.ino && opened.size === file.size);
    // Even a file growing after stat cannot cause an unbounded read.
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    requireData(size === Number(opened.size));
    // Invalid UTF-8 is undecodable content, not a missing publication. The checkpoint
    // parser rejects it; the digest reader reports uncertainty without metadata.
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    } catch {
      return "";
    }
  } finally {
    await handle.close();
  }
}
