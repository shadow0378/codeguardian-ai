import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import type { TaskInput } from "../types.js";
import { checkPath, decodeSnapshot, readLooseObject, RepairFailure, type RepairWorkspace } from "../agents/code-repair/workspace.js";

function unsafe(): never {
  throw new RepairFailure("UNSAFE_WORKSPACE", "Cannot establish an isolated, immutable Git snapshot.");
}

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

// Both directories are pre-provisioned, exclusive, local host directories, never task fields.
// Validate before withRun can create a run, lock or evidence file.
export async function checkIsolation(root: string | undefined, objects: string) {
  if (!root) unsafe();
  for (const path of [root, objects]) {
    if (!isAbsolute(path) || /^[/\\]{2}/.test(path) || resolve(path) !== path ||
        !(await lstat(path)).isDirectory() || await realpath(path) !== path) unsafe();
    for (const checkout of [process.cwd(), fileURLToPath(new URL("../../", import.meta.url))]) {
      const active = await realpath(checkout);
      if (contains(active, path) || contains(path, active)) unsafe();
    }
  }
  if (contains(root, objects) || contains(objects, root)) unsafe();
}

// A deliberately small read-only subset of Git's loose object format. No checkout,
// Git process, filters, replace refs, alternates, configuration, remote or lazy fetch.
export async function readRevisionObject(root: string, id: string, kind: "commit" | "tree" | "blob", signal: AbortSignal) {
  signal.throwIfAborted();
  const data = await readLooseObject(root, id, signal);
  if (data.length > 256 * 1024) unsafe();
  // Node's info:true overload returns consumption metadata in addition to the bytes.
  const { buffer: raw, engine } = inflateSync(data, { info: true, maxOutputLength: 256 * 1024 }) as unknown as
    { buffer: Buffer; engine: { bytesWritten: number } };
  if (engine.bytesWritten !== data.length) unsafe();
  const hash = createHash(id.length === 40 ? "sha1" : "sha256").update(raw).digest("hex");
  const start = raw.indexOf(0) + 1;
  if (!start || hash !== id || !raw.subarray(0, start).equals(Buffer.from(`${kind} ${raw.length - start}\0`))) unsafe();
  return raw.subarray(start);
}

// Shared read-only plumbing, not a path or revision grant. Callers still enforce their own scope.
export async function revisionRoot(root: string, revision: string, signal: AbortSignal) {
  const commit = await readRevisionObject(root, revision, "commit", signal);
  const end = commit.indexOf("\n\n");
  const headers = commit.toString("latin1", 0, end).split("\n");
  const tree = /^tree ([0-9a-f]+)$/.exec(headers[0]);
  if (end < 0 || !tree || tree[1].length !== revision.length || headers.slice(1).some(h => h.startsWith("tree "))) unsafe();
  return tree[1];
}

// Match a single exact component. Never follow a symlink, submodule or case alias.
function child(tree: Buffer, component: string, width: number, last: boolean): string {
  let match: string | undefined;
  for (let at = 0; at < tree.length;) {
    const space = tree.indexOf(32, at);
    const end = tree.indexOf(0, at);
    if (space <= at || end <= space + 1 || end + 1 + width > tree.length) unsafe();
    const name = tree.toString("utf8", space + 1, end);
    if (name.toLowerCase() === component.toLowerCase()) {
      const mode = tree.toString("latin1", at, space);
      if (match || name !== component || mode !== (last ? "100644" : "40000")) unsafe();
      match = tree.toString("hex", end + 1, end + 1 + width);
    }
    at = end + 1 + width;
  }
  return match ?? unsafe();
}

/** The disposable workspace is one in-memory file. Every read reconstructs it from
 * the authorized commit; the only candidate is the separate content-addressed diff. */
export function revisionWorkspace(root: string, input: TaskInput, baseHash: string, current: () => boolean): RepairWorkspace {
  const revision = input.run.baseCommit.toLowerCase();
  const path = input.task.issue.filePath;
  return {
    authorised: structuredClone(input), baseHash,
    async read(signal) {
      if (!current()) unsafe();
      checkPath(path);
      const parts = path.split("/");
      if (parts.length > 16) unsafe();
      let id = await revisionRoot(root, revision, signal);
      for (const [index, part] of parts.entries()) {
        const entries = await readRevisionObject(root, id, "tree", signal);
        id = child(entries, part, revision.length / 2, index === parts.length - 1);
      }
      const bytes = await readRevisionObject(root, id, "blob", signal);
      decodeSnapshot(bytes, baseHash);
      signal.throwIfAborted();
      if (!current()) unsafe();
      return bytes;
    }
  };
}
