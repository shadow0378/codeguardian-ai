import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../../code-repair/workspace.js";
import { parseIntObjective } from "../../parse-int-policy.js";
import type { SourceEntry, SourceManifest } from "../shared/manifest.js";
import { backendInventory, backendSources, dependencies, repairTarget } from "./backend-inventory.js";
import { compareDigests, isDigest, prepareCheckPolicy, uniqueDigests } from "./policy.js";

export const backendRepository = "shadow0378/codeguardian-ai";
export const backendLimits = Object.freeze({ files: 256, fileBytes: 128 * 1024, treeBytes: 4 * 1024 * 1024,
  depth: 16, entries: 512, preparationMs: 60_000 });
const kind = "codeguardian-backend/v2";
const compilation = Object.freeze(["tsc", "--noEmit"]);

/** Independent host review, never a candidate inventory or a workflow payload. */
export interface BackendReview {
  readonly repository: string;
  readonly baseCommit: string;
  readonly baseline: SourceManifest;
  readonly trusted: readonly SourceEntry[];
  readonly cases: readonly { readonly path: string; readonly ids: readonly string[] }[];
  readonly harnessDigest: string;
  readonly timeoutMs: number; // Existing clean-pair policy identity only. No execution in D2.
}

function invalid(): never {
  throw new TypeError("Invalid reviewed backend profile.");
}

function pins(files: readonly SourceEntry[], paths: readonly string[]) {
  if (!Array.isArray(files) || files.length !== paths.length) invalid();
  return Object.freeze(paths.map((path, index) => {
    const entry = files[index];
    if (entry?.path !== path || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        entry.size > backendLimits.fileBytes || !isDigest(entry.digest)) invalid();
    const pin = { path, size: entry.size, digest: entry.digest };
    if (!isDeepStrictEqual(pin, entry)) invalid();
    return Object.freeze(pin);
  }));
}

// Shared path and size pins only. The Git reader must still measure the actual bytes.
export function reviewedBaseline(baseline: SourceManifest) {
  const { inventoryDigest, digest } = baseline;
  const files = pins(baseline.files, backendSources);
  const expected = Object.freeze({ kind: "source-manifest/v1", inventoryDigest, files, digest } as const);
  if (!isDigest(inventoryDigest) || !isDigest(digest) || !isDeepStrictEqual(expected, baseline) ||
      files.reduce((total, file) => total + file.size, 0) > backendLimits.treeBytes) invalid();
  return expected;
}

function reviewedCases(cases: BackendReview["cases"], backendTests: readonly string[]) {
  if (!Array.isArray(cases) || cases.length !== backendTests.length) invalid();
  let count = 0;
  return backendTests.map((path, index) => {
    const row = cases[index];
    if (row?.path !== path || !uniqueDigests(row.ids) || !row.ids.length ||
        !isDeepStrictEqual(row, { path, ids: row.ids })) invalid();
    count += row.ids.length;
    if (count > 10_000) invalid();
    return [path, [...row.ids].sort(compareDigests)] as const;
  });
}

// Pin BEFORE requesting a repair. A structural-only or synthetic suite cannot opt into this read scope.
export function prepareBackend(review: BackendReview) {
  const { repository, baseCommit, baseline, trusted, cases, harnessDigest, timeoutMs } = review;
  if (repository !== backendRepository || !isDigest(harnessDigest) ||
      !isDeepStrictEqual(review, { repository, baseCommit, baseline, trusted, cases, harnessDigest, timeoutMs })) invalid();

  const expected = reviewedBaseline(baseline);
  const { inventoryDigest, digest, files } = expected;
  const { compiler, definitions, tests: backendTests } = backendInventory(baseCommit);
  const inputs = pins(trusted, [...definitions, ...dependencies].sort(compareDigests));
  const all = [...files, ...inputs];
  const bytes = all.reduce((total, entry) => total + entry.size, 0);
  if (all.length > backendLimits.files || bytes > backendLimits.treeBytes ||
      new Set(all.map(entry => entry.path.toLowerCase())).size !== all.length) invalid();

  const tests = reviewedCases(cases, backendTests);
  const regression = Object.freeze(["node", "--import", "tsx", "--test", "--test-concurrency=2", ...backendTests]);
  const byPath = new Map(inputs.map(entry => [entry.path, entry.digest]));
  const hashes = (paths: readonly string[]) => paths.map(path => [path, byPath.get(path)]);
  const dependencyDigest = sha256(JSON.stringify([kind, "dependencies", hashes(dependencies)]));
  const definitionsDigest = sha256(JSON.stringify([kind, "definitions", hashes(definitions), harnessDigest,
    compilation, compiler, regression, tests]));
  const { policyDigest, inventory, checks } = prepareCheckPolicy({ dependencyDigest, definitionsDigest,
    testIds: tests.flatMap(([, ids]) => ids), timeoutMs });
  const suiteHash = sha256(JSON.stringify([kind, repository, baseCommit, inventoryDigest, digest,
    repairTarget, parseIntObjective, policyDigest, backendLimits]));
  return Object.freeze({ kind, repository, baseCommit, expected, inputs, bytes, compilation, regression, checks,
    dependencyDigest, definitionsDigest, policyDigest, inventory, timeoutMs, suiteHash });
}

export type BackendPlan = ReturnType<typeof prepareBackend>;
