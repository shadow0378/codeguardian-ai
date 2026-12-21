import { bounded } from "../../../workflow/limits.js";
import { prepareComparison, type HostPolicy, type ProjectBinding, type ProjectTarget } from "./policy.js";
import { validateExecution, type Decision, type ExecutionRequest, type ExecutionResult,
  type PhaseEvidence, type Problem } from "./evidence.js";

/** An injected host capability, never a tool argument. No filesystem or process access here. */
export type ProjectExecutor = (request: ExecutionRequest, signal: AbortSignal) => Promise<ExecutionResult>;

// Intentionally incompatible with VerificationResult. There is no production success path.
export type MockComparison = Decision & {
  readonly kind: "mock-project-comparison/v1";
  readonly verified: false;
  readonly binding: ProjectBinding;
  readonly baseline?: PhaseEvidence;
  readonly candidate?: PhaseEvidence;
};

// Only compare complete, inventory-matched phases. An improvement is not a clean baseline.
export function compareComplete(baseline: PhaseEvidence, candidate: PhaseEvidence): Decision {
  const existing = new Set(baseline.compilation.diagnostics);
  const newFailure = candidate.compilation.diagnostics.some(id => !existing.has(id)) ||
    candidate.regression.tests.some((test, i) => test.status === "failed" && baseline.regression.tests[i].status !== "failed");
  if (newFailure) return { outcome: "rejected", reason: "REGRESSION" };
  if (candidate.compilation.exitCode || candidate.counts.failed) return { outcome: "rejected", reason: "BASELINE_FAILURE" };
  if (baseline.compilation.exitCode || baseline.counts.failed) return { outcome: "rejected", reason: "BASELINE_IMPROVED" };
  return { outcome: "would-pass" };
}

export async function runMockComparison(target: ProjectTarget, policy: HostPolicy, execute: ProjectExecutor,
                                        signal?: AbortSignal): Promise<MockComparison> {
  const { binding, inventory, timeoutMs } = prepareComparison(target, policy);
  const phases: { baseline?: PhaseEvidence; candidate?: PhaseEvidence } = {};
  const finish = (decision: Decision): MockComparison => ({ kind: "mock-project-comparison/v1", verified: false,
    binding, ...phases, ...decision });
  const stop = (reason: Problem) => finish({ outcome: "incomplete", reason });
  const controller = new AbortController();
  const cancel = () => controller.abort(); // Do not forward a caller's private reason.
  if (signal?.aborted) return stop("CANCELLED");
  signal?.addEventListener("abort", cancel, { once: true });
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(cancel, timeoutMs);
  try {
    for (const phase of ["baseline", "candidate"] as const) {
      const treeDigest = phase === "baseline" ? binding.baselineDigest : binding.candidateDigest;
      const request = Object.freeze({ binding, phase, treeDigest });
      const reply = await bounded(controller.signal, () => execute(request, controller.signal));
      if (signal?.aborted) return stop("CANCELLED");
      if (controller.signal.aborted || performance.now() >= deadline) return stop("TIMEOUT");
      const { problem, evidence } = validateExecution(request, inventory, structuredClone(reply), phases.baseline?.endedAt);
      if (evidence) phases[phase] = evidence;
      if (problem || !evidence) return stop(problem ?? "INCOMPLETE");
      if (performance.now() >= deadline || Date.parse(evidence.endedAt) - Date.parse(phases.baseline!.startedAt) > timeoutMs) {
        return stop("TIMEOUT");
      }
    }
    return finish(compareComplete(phases.baseline!, phases.candidate!));
  } catch {
    if (signal?.aborted) return stop("CANCELLED");
    return stop(controller.signal.aborted || performance.now() >= deadline ? "TIMEOUT" : "INFRASTRUCTURE_FAILURE");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    cancel();
  }
}
