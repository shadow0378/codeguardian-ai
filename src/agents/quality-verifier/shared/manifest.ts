import { isDeepStrictEqual, types } from "node:util";
import { checkPath, decodeSnapshot, sha256 } from "../../code-repair/workspace.js";
import { compareDigests as compareCodeUnits } from "../project/policy.js";

/** A trusted reader supplies the exact bytes of a regular file, not a precomputed hash. */
export interface SourceFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SourceEntry {
  readonly path: string;
  readonly size: number;
  readonly digest: string;
}

export interface SourceManifest {
  readonly kind: "source-manifest/v1";
  readonly inventoryDigest: string;
  readonly files: readonly SourceEntry[];
  readonly digest: string;
}

const maxFiles = 4096;
const maxFileBytes = 128 * 1024;
const maxTreeBytes = 16 * 1024 * 1024;

function invalid(): never {
  throw new TypeError("Invalid reviewed source inventory or file input.");
}

function checkList(list: readonly unknown[]) {
  if (!Array.isArray(list) || !list.length || list.length > maxFiles || Object.getPrototypeOf(list) !== Array.prototype ||
      Reflect.ownKeys(list).length !== list.length + 1) invalid();
  for (let i = 0; i < list.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(list, i);
    if (!entry?.enumerable || !("value" in entry)) invalid();
  }
}

function reviewedPaths(inventory: readonly string[]) {
  checkList(inventory);
  const files = new Set<string>();
  const directories = new Map<string, string>();
  for (const path of inventory) {
    if (typeof path !== "string" || path.length > 240) invalid();
    checkPath(path);
    const parts = path.split("/");
    if (parts.length > 16) invalid();
    // Reject aliases even in different leaves (src/a.ts and SRC/b.ts), and file/directory conflicts.
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      const key = dir.toLowerCase();
      if (files.has(key) || (directories.has(key) && directories.get(key) !== dir)) invalid();
      directories.set(key, dir);
    }
    const key = path.toLowerCase();
    if (files.has(key) || directories.has(key)) invalid();
    files.add(key);
  }
  return [...inventory].sort(compareCodeUnits);
}

function validFile(file: SourceFile) {
  if (!file || typeof file !== "object" || Object.getPrototypeOf(file) !== Object.prototype ||
      Reflect.ownKeys(file).length !== 2) return false;
  const path = Object.getOwnPropertyDescriptor(file, "path");
  const bytes = Object.getOwnPropertyDescriptor(file, "bytes");
  return path?.enumerable && typeof path.value === "string" && path.value.length <= 240 &&
    bytes?.enumerable && types.isUint8Array(bytes.value) && !types.isSharedArrayBuffer(bytes.value.buffer) &&
    bytes.value.byteLength <= maxFileBytes;
}

/** Measure only the exact independently reviewed inventory. No path or text normalization. */
export function createSourceManifest(inventory: readonly string[], sources: readonly SourceFile[]): SourceManifest {
  const paths = reviewedPaths(inventory);
  checkList(sources);
  if (sources.length !== paths.length || !sources.every(validFile)) invalid();
  const ordered = [...sources].sort((a, b) => compareCodeUnits(a.path, b.path));
  let total = 0;
  const files = ordered.map(({ path, bytes }, index) => {
    if (path !== paths[index]) invalid();
    const snapshot = new Uint8Array(bytes);
    total += snapshot.byteLength;
    if (total > maxTreeBytes) invalid();
    const digest = sha256(snapshot);
    decodeSnapshot(snapshot, digest); // Phase 7C text and sensitive-source checks; hash the original bytes.
    return Object.freeze({ path, size: snapshot.byteLength, digest });
  });
  const kind = "source-manifest/v1";
  const inventoryDigest = sha256(JSON.stringify(["source-inventory/v1", paths]));
  const rows = files.map(file => [file.path, file.size, file.digest]);
  const digest = sha256(JSON.stringify([kind, inventoryDigest, rows]));
  return Object.freeze({ kind, inventoryDigest, files: Object.freeze(files), digest });
}

/** Claims are comparisons only. Return the fresh, immutable measurement, never the submitted record. */
export function validateSourceManifest(inventory: readonly string[], sources: readonly SourceFile[], claim: unknown): SourceManifest {
  const measured = createSourceManifest(inventory, sources);
  if (!isDeepStrictEqual(measured, claim)) throw new TypeError("Source manifest does not match measured bytes.");
  return measured;
}
