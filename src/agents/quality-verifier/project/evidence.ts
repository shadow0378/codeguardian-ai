import { isDeepStrictEqual } from "node:util";
import type { VerificationResult } from "../../../types.js";
import { compareDigests, isDigest, uniqueDigests, type ProjectBinding } from "./policy.js";

export interface ExecutionRequest {
  readonly binding: ProjectBinding;
  readonly phase: "baseline" | "candidate";
  readonly treeDigest: string;
}

type TestResult = { readonly id: string; readonly status: "passed" | "failed" | "skipped" };
type Timing = Pick<VerificationResult, "startedAt" | "endedAt">;
type Measurements = Timing & {
  readonly compilation: { readonly exitCode: number; readonly diagnostics: readonly string[] };
  readonly regression: { readonly exitCode: number; readonly tests: readonly TestResult[] };
};
export type Interruption = "TIMEOUT" | "CANCELLED" | "INFRASTRUCTURE_FAILURE" | "INCOMPLETE";
export type ExecutionResult = { readonly request: ExecutionRequest } & (
  | ({ readonly status: "completed" } & Measurements)
  | { readonly status: Interruption }
);

type Counts = { total: number; passed: number; failed: number; skipped: number };
export type PhaseEvidence = Measurements & { readonly counts: Counts };
export type Problem = Interruption | "IDENTITY_MISMATCH" | "INVALID_RESULTS" | "TEST_COUNT_CHANGED" |
  "TEST_INVENTORY_CHANGED" | "SKIPPED_TESTS";
export type Decision =
  | { readonly outcome: "would-pass" }
  | { readonly outcome: "rejected"; readonly reason: "REGRESSION" | "BASELINE_FAILURE" | "BASELINE_IMPROVED" }
  | { readonly outcome: "incomplete"; readonly reason: Problem };

function timestamp(value: string) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

// Treat even a typed adapter's reply as untrusted data. Never retain raw diagnostics, test names or stderr.
export function validateExecution(expected: ExecutionRequest, inventory: readonly string[], reply: ExecutionResult,
                                  after?: string): { evidence?: PhaseEvidence; problem?: Problem } {
  const invalid = { problem: "INVALID_RESULTS" } as const;
  if (!reply || typeof reply !== "object") return { problem: "INCOMPLETE" };
  const { request, status } = reply;
  if (!isDeepStrictEqual(expected, request)) return { problem: "IDENTITY_MISMATCH" };
  if (status !== "completed") {
    if (!isDeepStrictEqual(reply, { request, status }) ||
        !["TIMEOUT", "CANCELLED", "INFRASTRUCTURE_FAILURE", "INCOMPLETE"].includes(status)) return invalid;
    return { problem: status };
  }
  const { startedAt, endedAt, compilation, regression } = reply;
  if (!compilation || !regression || !Array.isArray(regression.tests)) return { problem: "INCOMPLETE" };
  if (!timestamp(startedAt) || !timestamp(endedAt) || Date.parse(endedAt) < Date.parse(startedAt) ||
      (after && Date.parse(startedAt) < Date.parse(after))) return invalid;
  const { diagnostics } = compilation;
  if (!uniqueDigests(diagnostics) || !(diagnostics.length ? [1, 2] : [0]).includes(compilation.exitCode)) return invalid;
  const tests: readonly TestResult[] = regression.tests;
  if (tests.length !== inventory.length) return { problem: "TEST_COUNT_CHANGED" };
  const counts = { total: tests.length, passed: 0, failed: 0, skipped: 0 };
  const results: TestResult[] = [];
  for (const test of tests) {
    if (!test || !isDigest(test.id) || !["passed", "failed", "skipped"].includes(test.status)) return invalid;
    counts[test.status]++;
    results.push({ id: test.id, status: test.status });
  }
  results.sort((a, b) => compareDigests(a.id, b.id));
  if (results.some((test, index) => test.id !== inventory[index])) return { problem: "TEST_INVENTORY_CHANGED" };
  if (regression.exitCode !== (counts.failed ? 1 : 0)) return invalid;
  if (!isDeepStrictEqual(reply, { request, status, startedAt, endedAt,
    compilation: { exitCode: compilation.exitCode, diagnostics: [...diagnostics] },
    regression: { exitCode: regression.exitCode, tests: tests.map(({ id, status }) => ({ id, status })) } })) return invalid;
  const evidence = { startedAt, endedAt, counts, compilation: { exitCode: compilation.exitCode, diagnostics: [...diagnostics].sort(compareDigests) },
    regression: { exitCode: regression.exitCode, tests: results } };
  return counts.skipped ? { evidence, problem: "SKIPPED_TESTS" } : { evidence };
}
