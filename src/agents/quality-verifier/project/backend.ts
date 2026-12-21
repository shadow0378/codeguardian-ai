import { isDeepStrictEqual } from "node:util";
import { authorizeRevision, type RevisionGrant } from "../../../workflow/authorization.js";
import { bounded, deadline } from "../../../workflow/limits.js";
import { checkIsolation, readRevisionObject, revisionRoot } from "../../../workflow/revision.js";
import { sha256 } from "../../code-repair/workspace.js";
import { applyPatch, checkIdentity, checkScope, verifyEdit } from "../candidate.js";
import { validFormatting } from "../checks.js";
import { bindSourcePair, type SourceAttempt } from "../shared/binding.js";
import { createSourceManifest, validateSourceManifest, type SourceFile } from "../shared/manifest.js";
import { readBase, VerificationFailure, type VerificationInput } from "../workspace.js";
import { backendInventory, backendSources, repairTarget } from "./backend-inventory.js";
import { backendImageDefinition, prepareBackendImage, type BackendImageReview } from "./backend-image.js";
import { backendLimits, prepareBackend, type BackendPlan, type BackendReview } from "./backend-profile.js";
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

// Private to the fresh verify grant. Keep pinned definitions separate from shared source.
async function readTree(root: string, plan: BackendPlan, signal: AbortSignal, guard: () => void) {
  const pending = new Map([...plan.expected.files, ...plan.inputs].map(entry => [entry.path, entry]));
  const directories = new Set<string>();
  for (const path of pending.keys()) {
    const parts = path.split("/");
    if (parts.length > backendLimits.depth) reject();
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  }
  const exported = new Set(backendSources);
  const blobs = new Map<string, string>();
  let entries = 0;
  async function visit(id: string, prefix: string) {
    guard();
    const tree = await readRevisionObject(root, id, "tree", signal);
    for (const child of children(tree, plan.baseCommit.length / 2)) {
      guard();
      if (++entries > backendLimits.entries) reject();
      const path = prefix + child.name;
      if (child.directory) {
        if (excludedTrees.has(path)) continue;
        if (!directories.delete(path)) reject();
        await visit(child.id, `${path}/`);
      } else {
        if (excludedFiles.has(path)) continue;
        if (!pending.has(path) || blobs.has(path)) reject();
        blobs.set(path, child.id);
      }
    }
  }
  await visit(await revisionRoot(root, plan.baseCommit, signal), "");
  if (blobs.size !== pending.size || directories.size) reject();
  const sources: SourceFile[] = [];
  const trusted: SourceFile[] = [];
  for (const [path, pin] of pending) {
    guard();
    const bytes = await readRevisionObject(root, blobs.get(path)!, "blob", signal);
    if (bytes.length !== pin.size || sha256(bytes) !== pin.digest) reject();
    if (path === "tsconfig.json") checkCompiler(bytes);
    (exported.has(path) ? sources : trusted).push({ path, bytes: new Uint8Array(bytes) });
  }
  return { sources, trusted };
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

  const { sources: original, trusted } = await readTree(host.revision.objectRoot, plan, signal, guard);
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
  return { pair, attempt, trusted, guard };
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
  const { compiler, tests } = backendInventory(plan.baseCommit);
  const files = trusted.filter(file => Object.hasOwn(backendImageDefinition.context, file.path));
  const preparation = prepareBackendImage(image, { compiler, tests, files });
  if (preparation.suiteHash !== plan.suiteHash || preparation.policyDigest !== plan.policyDigest) reject();
  return { ...inputs, image, preparation };
}
