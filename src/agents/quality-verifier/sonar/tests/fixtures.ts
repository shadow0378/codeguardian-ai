import { sha256 } from "../../../code-repair/workspace.js";
import { parseIntObjective } from "../../../parse-int-policy.js";
import { prepareMockBinding } from "../binding.js";
import type { MockAnalysis, MockEvidence, MockPlan } from "../evidence.js";

export function fixture(
  suppliedContext?: MockPlan["destination"]["context"]
) {
  const context: MockPlan["destination"]["context"] =
    suppliedContext === undefined
      ? { kind: "branch", id: "fixture/isolated" }
      : suppliedContext;
  const occurrence = { rule: "typescript:S7773", filePath: "src/number.ts", line: 3,
    occurrenceDigest: sha256("fixture:global-parseInt-occurrence") } as const;
  const plan: MockPlan = {
    target: { repository: "offline/example", baseCommit: "1".repeat(40), workflowRunId: "mock-run-1",
      taskId: "10000000-0000-8000-8000-000000000001", retryCount: 0, patchRef: `patch:sha256:${sha256("fixture patch")}`,
      baselineDigest: sha256("baseline tree"), candidateDigest: sha256("candidate tree") },
    projectPolicy: { environmentDigest: sha256("mock environment"), dependencyDigest: sha256("dependencies"),
      definitionsDigest: sha256("definitions"), testIds: [sha256("test-b"), sha256("test-a")], timeoutMs: 5000 },
    projectEvidenceDigest: sha256("fixture clean project comparison"),
    original: { ...occurrence, organization: "offline", project: "source", context: { kind: "branch", id: "main" },
      key: "original-key", analysisId: "original-analysis", analyzedAt: "2026-01-01T00:00:00.000Z" },
    objective: parseIntObjective, baselineHash: sha256("original file"), candidateHash: sha256("candidate file"),
    candidateRevision: null,
    destination: { organization: "offline", project: "verification", context, scopeDigest: sha256("files"),
      configurationDigest: sha256("profile and exclusions"), scannerDigest: sha256("synthetic scanner") },
    windowStart: "2026-01-01T00:01:00.000Z", asOf: "2026-01-01T00:05:00.000Z"
  };
  const prepared = prepareMockBinding(plan)!;
  function analysis(phase: MockAnalysis["phase"]): MockAnalysis {
    const baseline = phase === "baseline";
    return { kind: "mock-sonar-analysis/v1", bindingDigest: prepared.digest, phase,
      destination: structuredClone(plan.destination), revision: baseline ? plan.target.baseCommit : plan.candidateRevision,
      treeDigest: baseline ? plan.target.baselineDigest : plan.target.candidateDigest,
      fileHash: baseline ? plan.baselineHash : plan.candidateHash, taskId: `${phase}-task`, analysisId: `${phase}-analysis`,
      startedAt: baseline ? plan.windowStart : "2026-01-01T00:03:00.000Z",
      completedAt: baseline ? "2026-01-01T00:02:00.000Z" : "2026-01-01T00:04:00.000Z",
      scannerExitCode: 0, taskStatus: "success", complete: true, fileAnalyzed: true, ruleActive: true,
      target: { ...occurrence, key: "reproduced-key", status: baseline ? "open" : "fixed" },
      otherFindingCount: 2, otherFindings: [sha256("existing-b"), sha256("existing-a")],
      qualityGate: baseline ? "failed" : "passed" };
  }
  const pair: MockEvidence = { kind: "mock-sonar-pair/v1",
    project: { kind: "mock-project-receipt/v1", binding: prepared.binding,
      evidenceDigest: plan.projectEvidenceDigest, outcome: "would-pass" },
    baseline: analysis("baseline"), candidate: analysis("candidate") };
  return { plan, pair };
}
