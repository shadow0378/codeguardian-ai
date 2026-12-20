import { sha256 } from "../../../code-repair/workspace.js";
import { taskInput } from "../../../code-repair/tests/fixtures.js";
import type { ExecutionRequest, ExecutionResult } from "../evidence.js";
import type { HostPolicy, ProjectTarget } from "../policy.js";

export const ids = [sha256("unit:one"), sha256("integration:two")];
export function fixture() {
  const { run: { repository, baseCommit, workflowRunId }, task: { taskId, retryCount } } = taskInput();
  const target: ProjectTarget = { repository, baseCommit, workflowRunId, taskId, retryCount,
    patchRef: `patch:sha256:${sha256("fixture patch")}`, baselineDigest: sha256("before"), candidateDigest: sha256("after") };
  const policy: HostPolicy = { dependencyDigest: sha256("dependencies"), definitionsDigest: sha256("trusted tests"),
    environmentDigest: sha256("mock environment"), testIds: [...ids], timeoutMs: 5000 };
  return { target, policy };
}

export function completed(request: ExecutionRequest, failure?: "first" | "second" | "compiler" | "different diagnostic") {
  const tests = ids.map((id, index) => ({ id,
    status: failure === (index === 0 ? "first" : "second") ? "failed" as const : "passed" as const }));
  const diagnostics = failure === "compiler" || failure === "different diagnostic" ? [sha256(failure)] : [];
  const startedAt = request.phase === "baseline" ? "2026-01-01T00:00:00.000Z" : "2026-01-01T00:00:01.000Z";
  return { request, status: "completed", startedAt, endedAt: startedAt,
    compilation: { exitCode: diagnostics.length ? 2 : 0, diagnostics },
    regression: { exitCode: tests.some(test => test.status === "failed") ? 1 : 0, tests } } satisfies ExecutionResult;
}
