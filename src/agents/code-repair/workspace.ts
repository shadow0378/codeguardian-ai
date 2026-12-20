import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { TaskInput } from "../../types.js";

export class RepairFailure extends Error {
  constructor(readonly code: string, message: string, readonly transient = false) {
    super(message);
  }
}

export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// A capability supplied by the coordinator, never from tool arguments. The hash
// must come from the authorised base revision, not from a fresh working-tree read.
export interface RepairWorkspace {
  readonly authorised: TaskInput;
  readonly baseHash: string;
  read(signal: AbortSignal): Promise<Uint8Array>;
}

const maxBytes = 128 * 1024;
const protectedName = /^(?:id_rsa|id_ed25519|auth|security|permissions?|env(?:ironment)?|node_modules|jenkinsfile|dockerfile|azure-pipelines|appveyor|bitbucket-pipelines|cloudbuild|codefresh|buildkite|ci|workflows?|package-lock|npm-shrinkwrap|pnpm-lock|yarn\.lock|bun\.lock)(?:[._-]|$)/i;
const protectedExtension = /\.(?:lockb?|lockfile|pem|key|crt|pfx|p12|env|keystore|jks|kdbx)(?:\.|$)/i;
const credentialName = /(?:^|[._-])(?:credentials?|secrets?|api[_-]?keys?|private[_-]?keys?|passwords?|tokens?)/i;

export function checkPath(path: string): void {
  const parts = path.split("/");
  if (path.length > 240 || parts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part) ||
      part === "." || part === ".." || part.endsWith(".") || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) {
    throw new RepairFailure("INVALID_PATH", "Expected a canonical repository-relative path.");
  }
  if (parts.some(part => part.startsWith(".") || protectedName.test(part) ||
      protectedExtension.test(part) || credentialName.test(part))) {
    throw new RepairFailure("PROTECTED_PATH", "The requested file is protected by repair policy.");
  }
  if (!/\.(?:md|txt|ts)$/i.test(path) || /\.d\.ts$/i.test(path)) {
    throw new RepairFailure("UNSUPPORTED_FILE", "Only documentation and TypeScript source are supported.");
  }
}

function unsafe(): never {
  throw new RepairFailure("UNSAFE_WORKSPACE", "Cannot establish safe access to the isolated snapshot.");
}

// Check every component, including the root. Only the final file must have
// a single directory entry (directory link counts vary by filesystem).
export function checkEntry(entry: { isSymbolicLink(): boolean; nlink: number }, file: boolean): void {
  if (entry.isSymbolicLink() || (file && entry.nlink !== 1)) unsafe();
}

/** Read only from a caller-owned, exclusively controlled disposable directory.
 * Never use a shared checkout or a directory with concurrent untrusted writers. */
export function fileWorkspace(root: string, input: TaskInput, baseHash: string): RepairWorkspace {
  const path = input.task.issue.filePath;
  return {
    authorised: structuredClone(input), baseHash,
    async read(signal) {
      checkPath(path);
      return readBounded(root, path, maxBytes, signal);
    }
  };
}

// No general-purpose path capability: only a validated path above or a full Git object ID.
export function readLooseObject(root: string, id: string, signal: AbortSignal) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) unsafe();
  return readBounded(root, `${id.slice(0, 2)}/${id.slice(2)}`, 256 * 1024, signal, true);
}

async function readBounded(root: string, path: string, limit: number, signal: AbortSignal, canonicalRoot = false) {
  if (!isAbsolute(root) || resolve(root) !== root) unsafe();
  checkEntry(await lstat(root), false);
  let target = await realpath(root);
  if (canonicalRoot && target !== root) unsafe();
  const parts = path.split("/");
  const filename = parts.pop()!;
  for (const part of parts) {
    signal.throwIfAborted();
    target = join(target, part);
    checkEntry(await lstat(target), false);
  }
  target = join(target, filename);
  const entry = await lstat(target);
  checkEntry(entry, true);
  if (!entry.isFile() || await realpath(target) !== target) unsafe();
  signal.throwIfAborted();
  const handle = await open(target, "r");
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.nlink !== 1) unsafe();
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    return bytes.subarray(0, size);
  } finally {
    await handle.close();
  }
}

export function decodeSnapshot(bytes: Uint8Array, baseHash: string): string {
  if (bytes.byteLength > maxBytes) throw new RepairFailure("FILE_TOO_LARGE", "Snapshot exceeds the repair size limit.");
  if (sha256(bytes) !== baseHash) throw new RepairFailure("STALE_SOURCE", "Source differs from the authorised snapshot.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new RepairFailure("BINARY_FILE", "Expected UTF-8 text.");
  }
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]|\r(?!\n)|[\u2028\u2029]/u.test(text)) {
    throw new RepairFailure("BINARY_FILE", "Unsupported control characters in source.");
  }
  // A diff includes unchanged context. Refuse common credential-bearing
  // sources even when they have an otherwise ordinary documentation name.
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:password|secret|token|api[_-]?key)\s*[:=]|:\/\/[^\s/:]+:[^\s/]+@/i.test(text)) {
    throw new RepairFailure("SENSITIVE_SOURCE", "Source may contain credentials.");
  }
  return text;
}
