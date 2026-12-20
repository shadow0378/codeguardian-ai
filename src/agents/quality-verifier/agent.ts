import { randomUUID } from "node:crypto";
import type { AgentExecutionEvent, AgentOutput, ExecutionError } from "../../types.js";
import { matchesParseIntFixture, parseIntObjective, type ParseIntFixtureOptions } from "../parse-int-policy.js";
import { applyPatch, checkIdentity, checkScope, verifyEdit } from "./candidate.js";
import { compilePair, regressions, testPair, validFormatting, type Comparison, type TrustedTest } from "./checks.js";
import { readBase, VerificationFailure, type VerificationInput, type VerificationSource } from "./workspace.js";

export type VerificationOutput = AgentOutput<"quality-verifier">;
export interface VerifierOptions extends VerificationSource, ParseIntFixtureOptions {
  readonly tests?: readonly TrustedTest[];
  readonly timeoutMs?: number;
  readonly requireSonar?: boolean;
  readonly onEvent?: (event: AgentExecutionEvent) => void;
}

type Check = VerificationOutput["checks"][number];
type Evidence = Record<string, unknown>;
const names = ["identity", "file-scope", "base-snapshot", "patch-integrity", "expected-change",
  "formatting", "typescript", "automated-tests", "regression", "sonarqube"] as const;

function requireCheck(value: boolean, code: string, message: string): void {
  if (!value) throw new VerificationFailure(code, message);
}

// Only trusted capabilities and immutable grants are retained. Never accept
// commands, paths to a checkout, or tests from the workflow payload.
export function createQualityVerifier(options: VerifierOptions) {
  const { workspace, resolvePatch, timeoutMs = 30_000, onEvent, requireSonar = false } = options;
  const authorised = structuredClone(workspace.authorised);
  const inScope = authorised.task.objective !== parseIntObjective || matchesParseIntFixture(authorised, options.offlineFixtureEvidence);
  const candidate = structuredClone(options.candidate);
  const tests = [...(options.tests ?? [])];
  const source: VerificationSource = {
    workspace: { authorised, baseHash: workspace.baseHash, read: workspace.read.bind(workspace) }, candidate, resolvePatch
  };
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new RangeError("Invalid verification timeout.");

  return async function verify(request: VerificationInput, signal?: AbortSignal): Promise<VerificationOutput> {
    const startedAt = new Date().toISOString();
    const input = structuredClone(request);
    const { taskId, retryCount, maxRetries } = authorised.task;
    const patchRef = candidate.patchRef;
    const checks: Check[] = [];
    const deadline = performance.now() + timeoutMs;
    const controller = new AbortController();
    const cancel = () => controller.abort(new VerificationFailure("CANCELLED", "Verification cancelled."));
    const timeout = () => controller.abort(new VerificationFailure("TIMEOUT", "Verification deadline exceeded.", true));
    const timer = setTimeout(timeout, timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const guard = () => {
      if (performance.now() >= deadline) timeout();
      controller.signal.throwIfAborted();
    };
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    let failure: ExecutionError | undefined;
    function recordFailure(error: VerificationFailure) {
      if (!failure || (failure.code === "BASELINE_FAILURE" && error.code === "REGRESSION")) {
        failure = { code: error.code, message: error.message, retryable: error.transient && retryCount < maxRetries };
      }
    }
    function emit(status: AgentExecutionEvent["status"], message: string) {
      try {
        onEvent?.({ eventId: randomUUID(), workflowRunId: authorised.run.workflowRunId, traceId: authorised.run.traceId,
          timestamp: new Date().toISOString(), step: { agent: "quality-verifier", taskId, retryCount }, status, message,
          ...(status === "failed" && failure ? { error: { ...failure } } : {}) });
      } catch { /* Observers cannot alter the verification decision. */ }
    }
    function report(name: string, status: Check["status"], start: number, evidence: Evidence) {
      checks.push({ name, status, details: JSON.stringify({ durationMs: Math.round(performance.now() - start), ...evidence }) });
    }
    function skip(name: string, reason: string, required = false) {
      report(name, "skipped", performance.now(), { reason, required });
      if (required) recordFailure(new VerificationFailure("CHECK_UNAVAILABLE", reason, true));
    }
    async function check<T>(name: string, run: () => T | Promise<T>, evidence: (result: T) => Evidence,
                            assess?: (result: T) => VerificationFailure | undefined): Promise<T> {
      const start = performance.now();
      try {
        const result = await Promise.race([Promise.resolve().then(() => { guard(); return run(); }), stopped]);
        guard();
        const issue = assess?.(result);
        if (issue) recordFailure(issue);
        report(name, issue ? "failed" : "passed", start, { ...evidence(result), reason: issue?.message });
        return result;
      } catch (cause) {
        const error = cause instanceof VerificationFailure ? cause :
          new VerificationFailure("CHECK_UNAVAILABLE", `Unable to complete ${name} safely.`, true);
        recordFailure(error);
        report(name, "failed", start, { code: error.code, reason: error.message });
        throw error;
      }
    }
    const comparisons: Comparison[] = [];
    async function compare(name: string, run: () => Promise<Comparison | undefined>, count?: number) {
      const result = await check(name, async () => {
        const data = await run();
        if (!data) throw new VerificationFailure("CHECK_UNAVAILABLE", `${name} did not supply a result.`, true);
        return data;
      }, data => ({ count, baselineFailures: data.baseline.length, candidateFailures: data.candidate.length,
        baseline: data.baseline.slice(0, 10), candidate: data.candidate.slice(0, 10) }), data => {
        if (regressions(data).length) return new VerificationFailure("REGRESSION", `New ${name} failure detected.`);
        if (data.candidate.length) return new VerificationFailure("BASELINE_FAILURE", `Pre-existing ${name} failure remains.`);
      });
      comparisons.push(result);
    }

    emit("running", "Checking the authorised repair candidate.");
    try {
      await check("identity", () => {
        checkIdentity(input, source);
        requireCheck(inScope, "UNAUTHORISED_TASK", "Expected matching offline fixture evidence for this task.");
      }, () => ({ patchRef }));
      await check("file-scope", () => checkScope(input), () => ({ files: 1 }));
      const base = await check("base-snapshot", () => readBase(source.workspace, controller.signal), file => ({ hash: file.hash }));
      const proposed = await check("patch-integrity", async () => {
        const patch = await resolvePatch(patchRef, controller.signal);
        guard();
        return applyPatch(input, base, patch);
      }, file => ({ hash: file.hash, patchRef }));
      const line = await check("expected-change", () => verifyEdit(input, base, proposed), value => ({ line: value }));
      await check("formatting", () => requireCheck(validFormatting(base, proposed, line),
        "INVALID_FORMATTING", "Line endings or trailing whitespace changed unexpectedly."), () => ({ line }));
      if (/\.ts$/i.test(base.path)) {
        await compare("typescript", () => compilePair(base, proposed, controller.signal));
      } else skip("typescript", "No TypeScript file changed.");
      if (tests.length) {
        await compare("automated-tests", () => testPair(tests, base, proposed, controller.signal), tests.length);
      } else skip("automated-tests", "No trusted test suite configured.", true);
      if (tests.length) {
        await check("regression", () => comparisons.flatMap(regressions), added => ({ newFailures: added.slice(0, 10) }),
          added => added.length ? new VerificationFailure("REGRESSION", "Candidate introduced new failures.") : undefined);
      } else skip("regression", "Required comparison results are missing.", true);
      skip("sonarqube", "No SonarQube analysis bound to this candidate.", requireSonar);
    } catch {
      // The failed check owns the sanitized error. Dependent checks cannot run.
      recordFailure(new VerificationFailure("CHECK_UNAVAILABLE", "Verification interrupted.", true));
      for (const name of names) {
        if (!checks.some(item => item.name === name)) skip(name, "Prerequisite did not complete.");
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
    emit(failure ? "failed" : "succeeded", failure?.message ?? "All mandatory checks passed for this candidate.");
    return { taskId, retryCount, patchRef, startedAt, endedAt: new Date().toISOString(), checks,
      outcome: failure ? { status: "failed", error: failure } : { status: "succeeded" } };
  };
}
