import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../../code-repair/workspace.js";
import type { VerificationInput } from "../workspace.js";
import { reconstructStagingInputs, type BackendHost } from "./backend.js";
import type { BackendImageReview } from "./backend-image.js";
import { backendInventory } from "./backend-inventory.js";
import { backendTreeDigest } from "./backend-staging.js";
import { compareDigests, isDigest } from "./policy.js";

export const evidenceLimits = Object.freeze({ nodes: 10_000, depth: 32, diagnostics: 256,
  runnerBytes: 32 * 1024, supervisorBytes: 4096, frameworkBytes: 4 * 1024 * 1024 });

export interface ReviewedNode {
  readonly id: string;
  readonly parent: string | null;
  readonly kind: "test" | "suite";
}

/** Independent host pins, not observations. D2 cases assign every node to exactly one file. */
export interface BackendHarnessReview {
  readonly imageDigest: string;
  readonly runnerDigest: string;
  readonly compilerDigest: string;
  readonly reporterDigest: string;
  readonly nodes: readonly ReviewedNode[];
}

function invalid(): never {
  throw new TypeError("Invalid reviewed backend execution profile.");
}

function harnessPins(review: BackendHarnessReview) {
  const { imageDigest, runnerDigest, compilerDigest, reporterDigest, nodes } = review;
  const pins = { imageDigest, runnerDigest, compilerDigest, reporterDigest };
  if (!Object.values(pins).every(isDigest) || !Array.isArray(nodes) || !nodes.length || nodes.length > evidenceLimits.nodes ||
      !isDeepStrictEqual(review, { ...pins, nodes })) invalid();
  const indexed = new Map<string, ReviewedNode>();
  for (const node of nodes) {
    const { id, parent, kind } = node;
    if (!isDigest(id) || indexed.has(id) || !(parent === null || isDigest(parent)) ||
        (kind !== "suite" && kind !== "test") || !isDeepStrictEqual(node, { id, parent, kind })) invalid();
    indexed.set(id, Object.freeze({ id, parent, kind }));
  }
  const ordered = [...indexed.values()].sort((a, b) => compareDigests(a.id, b.id));
  const digest = sha256(JSON.stringify(["backend-harness/v1", pins, ordered, evidenceLimits]));
  return { pins, indexed, digest };
}

/** Pin this in BackendReview.harnessDigest before requesting repair, never from an execution. */
export function backendHarnessDigest(review: BackendHarnessReview) {
  return harnessPins(review).digest;
}

function topology(ids: readonly string[], indexed: Map<string, ReviewedNode>) {
  const members = new Set(ids);
  const containers = new Set<string>();
  for (const id of ids) {
    const node = indexed.get(id);
    if (!node) invalid();
    let parent = node.parent;
    for (let depth = 1; parent !== null; depth++) {
      if (depth >= evidenceLimits.depth || !members.has(parent)) invalid(); // Includes cycles and cross-file edges.
      containers.add(parent);
      const ancestor = indexed.get(parent);
      if (!ancestor) invalid();
      parent = ancestor.parent;
    }
  }
  return Object.freeze([...ids].sort(compareDigests).map(id => {
    const node = indexed.get(id)!;
    const container = containers.has(id);
    if (node.kind === "suite" && !container) invalid();
    return Object.freeze({ ...node, container });
  }));
}

/** Expectations only. Reuse D2 authorization and D3B.1 raw context checks; never import a serialized pair. */
export async function prepareBackendExecution(host: BackendHost, input: VerificationInput, image: BackendImageReview,
                                              review: BackendHarnessReview, signal = new AbortController().signal) {
  const { pins, indexed, digest } = harnessPins(review);
  const { pair, preparation, image: checked, guard } = await reconstructStagingInputs(host, input, image, signal);
  const { plan, binding, revisionBinding, requireSonar } = pair;
  if (checked.backend.harnessDigest !== digest || indexed.size !== plan.inventory.length) invalid();
  const { compiler, tests } = backendInventory(plan.baseCommit);
  const trusted = new Map(plan.inputs.map(entry => [entry.path, entry]));
  const files = Object.freeze(tests.map((path, i) => {
    const entry = trusted.get(path)!;
    const nodes = topology(checked.backend.cases[i].ids, indexed);
    return Object.freeze({ ...entry, nodes });
  }));
  const { suiteHash, policyDigest, dependencyDigest, definitionsDigest, toolingDigest, preparationDigest } = preparation;
  const common = { ...pins, suiteHash, policyDigest, dependencyDigest, definitionsDigest, toolingDigest, preparationDigest,
    configDigest: preparation.compilerDigest, bindingDigest: binding.digest, revisionBinding, requireSonar };
  const body = { kind: "offline-backend-execution/v1", ...common, compiler, files, checks: plan.checks,
    compilation: plan.compilation, regression: plan.regression, timeoutMs: plan.timeoutMs } as const;
  const manifestDigest = sha256(JSON.stringify(body));
  const manifest = Object.freeze({ ...body, manifestDigest });
  function expected(phase: "baseline" | "candidate") {
    const source = pair[phase];
    const rows = [...source.files, ...plan.inputs].sort((a, b) => compareDigests(a.path, b.path));
    const inventory = new Map(rows.map(entry => [entry.path, entry]));
    const compilerInputs = sha256(JSON.stringify(["backend-compiler-inputs/v1", compiler.map(path => inventory.get(path))]));
    return Object.freeze({ ...common, phase, manifestDigest, sourceDigest: source.digest,
      treeDigest: backendTreeDigest(rows), compilerInputs });
  }
  const baseline = expected("baseline");
  const candidate = expected("candidate");
  guard();
  return Object.freeze({ manifest, baseline, candidate, verified: false, executionAuthorized: false, repairAuthorized: false } as const);
}

export type BackendExecution = Awaited<ReturnType<typeof prepareBackendExecution>>;
