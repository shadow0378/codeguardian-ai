import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { authorizeRevision, type RevisionGrant } from "../../../workflow/authorization.js";
import { bounded, deadline } from "../../../workflow/limits.js";
import { checkIsolation, readRevisionObject, revisionRoot } from "../../../workflow/revision.js";
import { sha256 } from "../../code-repair/workspace.js";
import { applyPatch, checkIdentity, checkScope, verifyEdit } from "../candidate.js";
import { validFormatting } from "../checks.js";
import { bindSourcePair, type SourceAttempt } from "../shared/binding.js";
import { createSourceManifest, validateSourceManifest, type SourceEntry, type SourceFile, type SourceManifest } from "../shared/manifest.js";
import type { BaselineSourceView } from "../sonar/handoff.js";
import { readBase, VerificationFailure, type VerificationInput } from "../workspace.js";
import { backendInventory, backendSources, dependencies, repairTarget } from "./backend-inventory.js";
import { backendBuildControls, backendImageDefinition, backendToolchainSpec, prepareBackendImage,
  type BackendImageReview } from "./backend-image.js";
import { backendLimits, backendRepository, prepareBackend, reviewedBaseline, type BackendPlan, type BackendReview } from "./backend-profile.js";
import { isDigest } from "./policy.js";
import type { DockerProjectHost } from "./docker.js";

export type BackendHost = Omit<DockerProjectHost, "image"> & { readonly review: BackendReview };

// Entries outside the reviewed export are recognized by exact name and mode only.
// Never open their objects, even to discover whether they contain more source.
const excludedTrees = new Set([".agents", ".omega", "docs", "frontend"]);
const excludedFiles = new Set([".env.example", ".gitignore", "AGENTS.md", "LICENSE", "README.md", "omega.blueprint.json",
  "omega.capabilities.json", "omega.eval.json", "omega.simulation.json", "omega.workflow.json", "scripts/diagnose-verification.ps1",
  "src/agents/quality-verifier/project/README.md", "src/agents/quality-verifier/shared/README.md",
  "src/agents/quality-verifier/sonar/README.md", "src/agents/quality-verifier/sonar/ACQUISITION.md",
  "src/agents/quality-verifier/sonar/SCANNER.md", "src/integrations/email/README.md", "src/server/README.md", "src/workflow/README.md"]);

function reject(): never {
  throw new VerificationFailure("INVALID_BACKEND_INPUT", "Cannot establish an authorized immutable backend pair.");
}

function* children(tree: Buffer, width: number) {
  const seen = new Set<string>();
  let previous = "";
  for (let at = 0; at < tree.length;) {
    const space = tree.indexOf(32, at);
    const end = tree.indexOf(0, at);
    const next = end + 1 + width;
    if (space <= at || end <= space + 1 || next > tree.length) reject();
    const mode = tree.toString("latin1", at, space);
    const name = tree.toString("latin1", space + 1, end);
    const directory = mode === "40000";
    const key = directory ? `${name}/` : name; // Git tree order treats directories as ending in '/'.
    if ((!directory && mode !== "100644") || !/^[\w.-]{1,240}$/.test(name) || name.endsWith(".") ||
        seen.has(name.toLowerCase()) || key <= previous) reject();
    previous = key;
    seen.add(name.toLowerCase());
    yield { name, directory, id: tree.toString("hex", end + 1, next) };
    at = next;
  }
}

// Check the reviewed compiler scope as data, never by loading a tsconfig, plugin or package script.
// The host also pins exact bytes; a narrower, freshly hashed config is still not this profile.
function checkCompiler(bytes: Buffer) {
  const config: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!isDeepStrictEqual(config, {
    compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true,
      skipLibCheck: true, noEmit: true, types: ["node"] },
    include: ["quickstart.ts", "tools.ts", "skills.ts", "scripts/**/*.ts", "src/**/*.ts"]
  })) reject();
}

// Canonical Git order. The document is layout-only, not an image input or a builder control.
const backendDirectory = [...backendBuildControls, { name: "README.md",
  sha1: "c218d38d9a91a100df31ea7ecdaf756f9ec110f3",
  sha256: "d9e78a941095a964448cac8e68f30f6e3c14be04f5d21bdce30a0a262a29610f" }];
// 3aec218: accept only the complete previous set, never a mix of old and new pins.
const previousDirectory = [
  { name: "Dockerfile", sha1: "13437ea5d36ffa66686acf5a2583c0fa865fe527",
    sha256: "51b7860c9a487a80b437d4e36d8e0623f4283d5956d4067dc33c8dcc4c93cef2",
    digest: "b4b3323e042b5d0c2712aa460c1a17356ce3d9dfa302c7a21d27eb23e95d9604" },
  backendBuildControls[1], // Identical deny-by-default filter.
  { name: "README.md", sha1: "eb7b651aee5820024633b689f14e1f3c49ae6ec3",
    sha256: "96369e66c3da433dfa616f865b7e5fe933474d36c29347be83e2490afb8cf48e" }
];

// Both grants require the complete reviewed Git layout. Baseline observation never opens support blobs.
async function readTree(root: string, baseCommit: string, purpose: "baseline" | "pair", pins: readonly SourceEntry[],
                        signal: AbortSignal, guard: () => void) {
  const { definitions } = backendInventory(baseCommit);
  const pending = new Set([...backendSources, ...definitions, ...dependencies]);
  const directories = new Set<string>();
  for (const path of pending) {
    const parts = path.split("/");
    if (parts.length > backendLimits.depth) reject();
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  }
  const exported = new Set(backendSources);
  const blobs = new Map<string, string>();
  let entries = 0;
  let preparationPolicy: string = backendImageDefinition.policy;
  // Older revisions have no such directory. If present it must match in full;
  // it never contributes files to either source manifests or staged support.
  async function checkBackendDirectory(id: string) {
    const tree = await readRevisionObject(root, id, "tree", signal);
    const format = baseCommit.length === 40 ? "sha1" : "sha256";
    let index = 0;
    let directory = previousDirectory;
    for (const child of children(tree, baseCommit.length / 2)) {
      guard();
      if (index === 0 && child.id === backendBuildControls[0][format]) {
        directory = backendDirectory;
        preparationPolicy = backendToolchainSpec.preparationPolicy;
      }
      const pin = directory[index++];
      if (++entries > backendLimits.entries || !pin || child.directory || child.name !== pin.name || child.id !== pin[format]) reject();
      if (purpose === "pair" && "digest" in pin) {
        const bytes = await readRevisionObject(root, child.id, "blob", signal);
        if (sha256(bytes) !== pin.digest) reject();
      }
    }
    if (index !== directory.length) reject();
  }
  async function visit(id: string, prefix: string) {
    guard();
    const tree = await readRevisionObject(root, id, "tree", signal);
    for (const child of children(tree, baseCommit.length / 2)) {
      guard();
      if (++entries > backendLimits.entries) reject();
      const path = prefix + child.name;
      if (child.directory) {
        if (excludedTrees.has(path)) continue;
        if (path === "docker/backend") {
          await checkBackendDirectory(child.id);
          continue;
        }
        if (!directories.delete(path)) reject();
        await visit(child.id, `${path}/`);
      } else {
        if (excludedFiles.has(path)) continue;
        if (!pending.has(path) || blobs.has(path)) reject();
        blobs.set(path, child.id);
      }
    }
  }
  await visit(await revisionRoot(root, baseCommit, signal), "");
  if (blobs.size !== pending.size || directories.size) reject();
  const sources: SourceFile[] = [];
  const trusted: SourceFile[] = [];
  for (const pin of pins) {
    guard();
    const { path } = pin;
    const bytes = await readRevisionObject(root, blobs.get(path)!, "blob", signal);
    if (bytes.length !== pin.size || sha256(bytes) !== pin.digest) reject();
    if (path === "tsconfig.json") checkCompiler(bytes);
    (exported.has(path) ? sources : trusted).push({ path, bytes: new Uint8Array(bytes) });
  }
  return { sources, trusted, preparationPolicy };
}

/** The project owner supplies these expectations independently, not by echoing a Sonar request. */
export interface BaselineSourceApproval {
  readonly purpose: "observe-baseline-source-once/v1";
  readonly challenge: string;
  readonly approved: true;
  readonly expiresAt: number;
  readonly repository: typeof backendRepository;
  readonly baseCommit: string;
  readonly manifest: SourceManifest;
  readonly requestDigest: string;
}

export interface BaselineSourceHost {
  readonly repository: typeof backendRepository;
  readonly objectRoot: string;
  readonly runRoot: string;
  readonly approve: (challenge: string, signal: AbortSignal) => Promise<BaselineSourceApproval | undefined>;
}

function record(value: unknown, ...keys: string[]) {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== keys.length) return false;
  return keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && "value" in field;
  });
}

/** Private staging input boundary. Bind one owner and consume the challenge even on refusal or cancellation. */
export function createBaselineAcquisition(host: BaselineSourceHost) {
  const valid = record(host, "repository", "objectRoot", "runRoot", "approve");
  const { repository, objectRoot, runRoot, approve } = host;
  let claimed = false;
  return async (request: BaselineSourceView["identity"], signal: AbortSignal) => {
    if (claimed || !valid || repository !== backendRepository || signal.aborted) return;
    claimed = true;
    try {
      if (!record(request, "kind", "repository", "baseCommit", "manifestDigest", "requestDigest")) return;
      const identity = Object.freeze({ ...request });
      if (identity.kind !== "immutable-git-baseline/v1" || identity.repository !== repository ||
          !isDigest(identity.manifestDigest) || !isDigest(identity.requestDigest)) return;
      backendInventory(identity.baseCommit); // Require a full lowercase object ID, not a ref.
      const budgetEnd = performance.now() + backendLimits.preparationMs;
      const challenge = randomUUID();
      const decision = await bounded(signal, () => approve(challenge, signal));
      if (!decision || !record(decision, "purpose", "challenge", "approved", "expiresAt", "repository", "baseCommit",
        "manifest", "requestDigest")) return;
      const { expiresAt, baseCommit, manifest } = decision;
      const remaining = expiresAt - Date.now();
      if (decision.purpose !== "observe-baseline-source-once/v1" || decision.challenge !== challenge ||
          decision.approved !== true || decision.repository !== repository || baseCommit !== identity.baseCommit ||
          decision.requestDigest !== identity.requestDigest || !Number.isSafeInteger(expiresAt) ||
          remaining <= 0 || remaining > backendLimits.preparationMs) return;
      const end = Math.min(budgetEnd, performance.now() + remaining);
      const expected = reviewedBaseline(manifest);
      if (expected.digest !== identity.manifestDigest) return;
      function guard() {
        if (signal.aborted || Date.now() >= expiresAt || performance.now() >= end) {
          throw new VerificationFailure("INVALID_BASELINE_SOURCE", "Inactive baseline source grant.");
        }
      }
      guard();
      await checkIsolation(runRoot, objectRoot);
      guard();
      const { sources } = await readTree(objectRoot, baseCommit, "baseline", expected.files, signal, guard);
      const baseline = validateSourceManifest(backendSources, sources, expected);
      guard();
      return { runRoot, objectRoot, identity, baseline, sources, guard, expiresAt };
    } catch {
      // No stage yet. A clean refusal never exposes host errors, paths or partial inputs.
      return undefined;
    }
  };
}

function checkArtifact(input: VerificationInput, artifact: BackendHost["artifact"], grant: RevisionGrant) {
  const { task, change } = input;
  if (!isDeepStrictEqual(artifact, { taskId: task.taskId, retryCount: task.retryCount, filePath: repairTarget,
    baseHash: grant.workspace.baseHash, patchRef: change.patchRef, requireSonar: grant.requireSonar,
    bindingHash: grant.bindingHash })) reject();
}

async function reconstruct(host: Pick<BackendHost, "revision" | "artifact" | "resolvePatch">,
                           input: VerificationInput, plan: BackendPlan, grant: RevisionGrant,
                           signal: AbortSignal, guard: () => void) {
  const { run, task, change } = input;
  const { workspace } = grant;
  checkIdentity(input, { workspace, candidate: change, resolvePatch: host.resolvePatch });
  checkScope(input);
  checkArtifact(input, host.artifact, grant);
  const before = await readBase(workspace, signal);
  guard();
  const patch = await bounded(signal, async () => host.resolvePatch(change.patchRef, signal));
  if (typeof patch !== "string" || Buffer.byteLength(patch) > 512 * 1024) reject();
  const after = applyPatch(input, before, patch);
  const edited = Buffer.from(after.text);
  if (edited.length > backendLimits.fileBytes || plan.bytes - Buffer.byteLength(before.text) + edited.length > backendLimits.treeBytes ||
      !validFormatting(before, after, verifyEdit(input, before, after))) reject();
  guard();

  const pins = [...plan.expected.files, ...plan.inputs];
  const { sources: original, trusted, preparationPolicy } = await readTree(host.revision.objectRoot, plan.baseCommit,
    "pair", pins, signal, guard);
  const baseline = validateSourceManifest(backendSources, original, plan.expected);
  if (baseline.files.find(file => file.path === repairTarget)?.digest !== before.hash) reject();
  const proposed = original.map(({ path, bytes }) => ({ path, bytes: new Uint8Array(path === repairTarget ? edited : bytes) }));
  const candidate = createSourceManifest(backendSources, proposed);
  const attempt: SourceAttempt = { repository: run.repository, baseCommit: run.baseCommit, workflowRunId: run.workflowRunId,
    taskId: task.taskId, retryCount: task.retryCount, filePath: repairTarget, patchRef: change.patchRef, policyDigest: plan.policyDigest };
  const binding = bindSourcePair(attempt, backendSources, original, proposed);
  guard();
  const pair = Object.freeze({ kind: "offline-backend-pair/v1", verified: false, plan, baseline, candidate, binding,
    revisionBinding: grant.bindingHash, requireSonar: grant.requireSonar,
    // Not serialized. No mutable view of either retained tree ever leaves the host.
    sources(phase: "baseline" | "candidate"): SourceFile[] {
      guard();
      if (phase !== "baseline" && phase !== "candidate") reject();
      return (phase === "baseline" ? original : proposed).map(({ path, bytes }) => ({ path, bytes: new Uint8Array(bytes) }));
    }
  } as const);
  return { pair, attempt, trusted, guard, preparationPolicy };
}

async function authorizedBackend(host: BackendHost, request: VerificationInput, signal?: AbortSignal) {
  const budget = deadline(backendLimits.preparationMs, signal);
  const end = performance.now() + backendLimits.preparationMs;
  let lease: ReturnType<typeof deadline> | undefined;
  try {
    budget.signal.throwIfAborted();
    const { review, revision, branch, scanHash, runRoot, artifact, resolvePatch } = host;
    if (!isDeepStrictEqual(host, { review, revision, branch, scanHash, runRoot, artifact, resolvePatch })) reject();
    const plan = prepareBackend(review);
    const input = structuredClone(request);
    const { change, ...attempt } = input;
    if (!change || input.run.repository !== plan.repository || input.run.baseCommit !== plan.baseCommit ||
        input.task.issue.filePath !== repairTarget || revision.policy.suiteHash !== plan.suiteHash) reject();
    const authority = { ...revision, tests: [...revision.tests], policy: structuredClone(revision.policy) };
    const fixed = { revision: authority, artifact: structuredClone(artifact), resolvePatch };
    await checkIsolation(runRoot, authority.objectRoot);
    const grant = await authorizeRevision(authority, attempt, branch, scanHash, change, budget.signal);
    if (!grant) reject();
    lease = deadline(Math.max(0, grant.expiresAt - Date.now()), budget.signal);
    const active = lease.signal;
    const guard = () => {
      if (!grant.current() || active.aborted || performance.now() >= end) reject();
    };
    guard();
    const result = await reconstruct(fixed, input, plan, grant, active, guard);
    return { ...result, expiresAt: grant.expiresAt, runRoot, objectRoot: authority.objectRoot };
  } catch {
    // Do not disclose private object locations, approval errors or resolver output.
    reject();
  } finally {
    lease?.close();
    budget.close();
  }
}

/** Host-only preparation. No executor, test callback, checkout, image or workflow result. */
export async function reconstructBackend(host: BackendHost, request: VerificationInput, signal?: AbortSignal) {
  return (await authorizedBackend(host, request, signal)).pair;
}

/** Private staging boundary. Never accept a serialized pair, image receipt or source list. */
export async function reconstructStagingInputs(host: BackendHost, request: VerificationInput,
                                               review: BackendImageReview, signal: AbortSignal) {
  const image = structuredClone(review);
  if (!isDeepStrictEqual(image.backend, host.review)) reject();
  const inputs = await authorizedBackend(host, request, signal);
  const { pair: { plan }, trusted, guard } = inputs;
  guard();
  if (image.preparationPolicy !== inputs.preparationPolicy) reject();
  const { compiler, tests } = backendInventory(plan.baseCommit);
  const files = trusted.filter(file => Object.hasOwn(backendImageDefinition.context, file.path));
  const preparation = prepareBackendImage(image, { compiler, tests, files });
  if (preparation.suiteHash !== plan.suiteHash || preparation.policyDigest !== plan.policyDigest) reject();
  return { ...inputs, image, preparation };
}
