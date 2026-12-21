import { request } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { authorizeRevision, type RevisionHost } from "../../../workflow/authorization.js";
import { bounded, deadline } from "../../../workflow/limits.js";
import { checkIsolation } from "../../../workflow/revision.js";
import type { ArtifactRef } from "../../../workflow/types.js";
import { decodeSnapshot } from "../../code-repair/workspace.js";
import { applyPatch, checkIdentity, checkScope, verifyEdit } from "../candidate.js";
import { testPair, validFormatting } from "../checks.js";
import { readBase, type VerificationInput, type VerificationSource } from "../workspace.js";
import { EngineError, inspectImage, runContainer, type ContainerReceipt, type Engine, type EngineProblem } from "./docker-engine.js";
import { dockerPolicy, dockerSuiteHash, modulePath, sourceHashes, treeDigest, validImage, type VerificationImage } from "./docker-profile.js";
import { validateExecution, type Decision, type PhaseEvidence, type Problem } from "./evidence.js";
import { compareComplete } from "./executor.js";
import { compareDigests as compareCodeUnits, prepareComparison, type ProjectBinding } from "./policy.js";

/** Privileged in-process capabilities, never serialized as tool parameters. */
export interface DockerProjectHost {
  readonly revision: RevisionHost;
  readonly runRoot: string;
  readonly branch: string;
  readonly scanHash: string;
  readonly artifact: ArtifactRef;
  readonly resolvePatch: VerificationSource["resolvePatch"];
  readonly image: VerificationImage;
}

// Local Engine HTTP only. No Docker CLI, credential helper, registry, remote
// endpoint, inherited environment or implicit image pull. No socket in either container.
const localEngine: Engine = (method, path, signal, body) => new Promise((resolve, reject) => {
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\dockerDesktopLinuxEngine" : "/var/run/docker.sock";
  const data = body && Buffer.from(JSON.stringify(body));
  const call = request({ socketPath, agent: false, method, path: `/v1.45${path}`, signal,
    headers: { "Content-Type": "application/json", "Content-Length": data?.length ?? 0 } }, response => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 128 * 1024) response.destroy(new EngineError("INVALID_RESULTS"));
      else chunks.push(chunk);
    });
    response.once("error", reject);
    response.once("end", () => {
      if (!response.complete) return reject(new EngineError("INCOMPLETE"));
      resolve({ status: response.statusCode ?? 0, bytes: Buffer.concat(chunks) });
    });
  });
  call.once("error", reject);
  call.end(data);
});

type Evidence = {
  binding?: ProjectBinding;
  revisionBinding?: string;
  imageId?: string;
  baseline?: PhaseEvidence;
  candidate?: PhaseEvidence;
  containers: ContainerReceipt[];
};
type Failure = Exclude<Decision, { outcome: "would-pass" }> |
  { outcome: "rejected"; reason: "AUTHORIZATION_REQUIRED" | "INVALID_INPUT" | "INVALID_CANDIDATE" } |
  { outcome: "unavailable"; reason: EngineProblem | "SONAR_REQUIRED" };
export type DockerComparison = Evidence & { kind: "docker-project-comparison/v1" } & (
  | { verified: true; outcome: "verified" }
  | ({ verified: false } & Failure)
);

async function compare(host: DockerProjectHost, input: VerificationInput, engine: Engine, signal?: AbortSignal):
    Promise<Evidence & (Failure | { outcome: "would-pass" })> {
  const evidence: Evidence = { containers: [] };
  const rejected = (reason: "AUTHORIZATION_REQUIRED" | "INVALID_INPUT" | "INVALID_CANDIDATE") =>
    ({ ...evidence, outcome: "rejected", reason } as const);
  const incomplete = (reason: Problem) => ({ ...evidence, outcome: "incomplete", reason } as const);
  const unavailable = (reason: EngineProblem | "SONAR_REQUIRED") =>
    ({ ...evidence, outcome: "unavailable", reason } as const);
  if (signal?.aborted) return incomplete("CANCELLED");
  if (!host?.revision?.approve) return rejected("AUTHORIZATION_REQUIRED");
  if (!validImage(host.image)) return unavailable("INVALID_IMAGE");
  const image = structuredClone(host.image);
  const policy = dockerPolicy(image);
  const budget = deadline(policy.timeoutMs, signal);
  const end = performance.now() + policy.timeoutMs;
  let lease: ReturnType<typeof deadline> | undefined;
  let stage: "authorization" | "source" | "image" | "execution" = "authorization";
  try {
    const { runRoot, branch, scanHash, resolvePatch } = host;
    const revision = { ...host.revision, tests: [...host.revision.tests], policy: structuredClone(host.revision.policy) };
    const artifact = structuredClone(host.artifact);
    const { change, ...attempt } = structuredClone(input);
    const { run, task } = attempt;
    if (!change || run.repository !== "offline/reviewed-numbers" || task.issue.filePath !== modulePath ||
        !isDeepStrictEqual(Object.keys(host).sort(compareCodeUnits),
          ["artifact", "branch", "image", "resolvePatch", "revision", "runRoot", "scanHash"])) {
      return rejected("INVALID_INPUT");
    }
    if (revision.policy.suiteHash !== dockerSuiteHash(image)) return rejected("AUTHORIZATION_REQUIRED");
    await checkIsolation(runRoot, revision.objectRoot);
    const grant = await authorizeRevision(revision, attempt, branch, scanHash, change, budget.signal);
    if (!grant || artifact.bindingHash !== grant.bindingHash || artifact.requireSonar !== grant.requireSonar) {
      return rejected("AUTHORIZATION_REQUIRED");
    }
    if (grant.requireSonar) return unavailable("SONAR_REQUIRED");
    lease = deadline(Math.max(0, grant.expiresAt - Date.now()), budget.signal);
    const active = lease.signal;
    const guard = () => {
      active.throwIfAborted();
      if (!grant.current()) throw new Error("Expired revision grant.");
      if (performance.now() >= end) throw new EngineError("TIMEOUT");
    };
    const request = { ...attempt, change };
    const { workspace } = grant;
    stage = "source";
    checkIdentity(request, { workspace, candidate: change, resolvePatch });
    checkScope(request);
    if (artifact.taskId !== task.taskId || artifact.retryCount !== task.retryCount || artifact.patchRef !== change.patchRef ||
        artifact.filePath !== modulePath || artifact.baseHash !== workspace.baseHash) return rejected("INVALID_CANDIDATE");
    const baseline = await readBase(workspace, active);
    const patch = await bounded(active, async () => resolvePatch(change.patchRef, active));
    const candidate = applyPatch(request, baseline, patch);
    decodeSnapshot(Buffer.from(candidate.text), candidate.hash);
    if (baseline.hash !== sourceHashes.baseline || candidate.hash !== sourceHashes.candidate ||
        !validFormatting(baseline, candidate, verifyEdit(request, baseline, candidate))) return rejected("INVALID_CANDIDATE");
    const tests = await bounded(active, () => testPair(grant.tests, baseline, candidate, active));
    if (!tests || tests.baseline.length || tests.candidate.length) return rejected("INVALID_CANDIDATE");
    guard();

    const { binding, inventory } = prepareComparison({ repository: run.repository, baseCommit: run.baseCommit,
      workflowRunId: run.workflowRunId, taskId: task.taskId, retryCount: task.retryCount, patchRef: change.patchRef,
      baselineDigest: treeDigest(baseline.hash, image.definitionsDigest),
      candidateDigest: treeDigest(candidate.hash, image.definitionsDigest) }, policy);
    evidence.binding = binding;
    evidence.revisionBinding = grant.bindingHash;
    evidence.imageId = image.imageId;
    stage = "image";
    await inspectImage(engine, image, active);
    stage = "execution";
    for (const phase of ["baseline", "candidate"] as const) {
      guard();
      const treeDigest = phase === "baseline" ? binding.baselineDigest : binding.candidateDigest;
      const expected = Object.freeze({ binding, phase, treeDigest });
      // Unlike a mock executor, do not race disposal against cancellation.
      const reply = await runContainer(engine, image, expected, { baseline, candidate }[phase].text, evidence.containers, active);
      guard();
      const result = validateExecution(expected, inventory, reply, evidence.baseline?.endedAt);
      if (result.evidence) evidence[phase] = result.evidence;
      if (result.problem || !result.evidence) return incomplete(result.problem ?? "INCOMPLETE");
    }
    const [first, second] = evidence.containers;
    if (first.containerId === second.containerId || !first.removed || !second.removed) return incomplete("IDENTITY_MISMATCH");
    guard();
    return { ...evidence, ...compareComplete(evidence.baseline!, evidence.candidate!) };
  } catch (error) {
    if (error instanceof EngineError && error.code === "CLEANUP_UNCONFIRMED") return unavailable(error.code);
    if (signal?.aborted) return incomplete("CANCELLED");
    if (budget.signal.aborted || performance.now() >= end) return incomplete("TIMEOUT");
    if (lease?.signal.aborted || stage === "authorization") return rejected("AUTHORIZATION_REQUIRED");
    if (stage === "source") return rejected("INVALID_CANDIDATE");
    if (!(error instanceof EngineError)) return unavailable(stage === "image" ? "DOCKER_UNAVAILABLE" : "INFRASTRUCTURE_FAILURE");
    const { code } = error;
    if (code === "INVALID_RESULTS" || code === "INCOMPLETE" || code === "TIMEOUT") return incomplete(code);
    return unavailable(code);
  } finally {
    lease?.close();
    budget.close();
  }
}

/** The sole genuine path closes over the local transport. No caller-supplied
 * executor or prior JSON result can be promoted into a verified comparison. */
export async function verifyDockerProject(host: DockerProjectHost, input: VerificationInput,
                                          signal?: AbortSignal): Promise<DockerComparison> {
  const result = await compare(host, input, localEngine, signal);
  const kind = "docker-project-comparison/v1";
  return result.outcome === "would-pass" ? { ...result, kind, verified: true, outcome: "verified" } :
    { ...result, kind, verified: false };
}

export async function rehearseDockerProject(host: DockerProjectHost, input: VerificationInput, fake: Engine, signal?: AbortSignal) {
  const result = await compare(host, input, fake, signal);
  return { ...result, kind: "mock-project-comparison/v1", verified: false } as const;
}
