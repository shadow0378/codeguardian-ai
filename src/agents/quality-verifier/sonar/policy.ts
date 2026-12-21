import { isDeepStrictEqual } from "node:util";
import { compareDigests } from "../project/policy.js";
import { canonicalDigest, fields, identifier, inventory, prepareMockBinding, timestamp } from "./binding.js";
import type { MockAnalysis, MockAssessment, MockEvidence, MockPlan, Unavailable } from "./evidence.js";

type Prepared = NonNullable<ReturnType<typeof prepareMockBinding>>;

export function validProject(plan: MockPlan, expected: Prepared, project: MockEvidence["project"]) {
  return fields(project, "kind", "binding", "evidenceDigest", "outcome") && project.kind === "mock-project-receipt/v1" &&
    project.outcome === "would-pass" && project.evidenceDigest === plan.projectEvidenceDigest &&
    fields(project.binding, ...Object.keys(expected.binding)) &&
    fields(project.binding.checks, ...Object.keys(expected.binding.checks)) &&
    isDeepStrictEqual(project.binding, expected.binding);
}

export function validateAnalysis(plan: MockPlan, expected: Prepared, phase: MockAnalysis["phase"],
                                 data: MockAnalysis): Unavailable | undefined {
  if (!fields(data, "kind", "bindingDigest", "phase", "destination", "revision", "treeDigest", "fileHash", "taskId",
    "analysisId", "startedAt", "completedAt", "scannerExitCode", "taskStatus", "complete", "fileAnalyzed", "ruleActive",
    "target", "otherFindingCount", "otherFindings", "qualityGate") || data.kind !== "mock-sonar-analysis/v1" ||
    !identifier(data.analysisId) || !identifier(data.taskId)) return "INVALID_EVIDENCE";

  const baseline = phase === "baseline";
  if (data.phase !== phase || data.bindingDigest !== expected.digest ||
      data.treeDigest !== (baseline ? plan.target.baselineDigest : plan.target.candidateDigest) ||
      data.fileHash !== (baseline ? plan.baselineHash : plan.candidateHash) ||
      data.revision !== (baseline ? plan.target.baseCommit : plan.candidateRevision)) return "IDENTITY_MISMATCH";
  if (!fields(data.destination, ...Object.keys(plan.destination)) || !fields(data.destination.context, "kind", "id") ||
      !isDeepStrictEqual(data.destination, plan.destination) || data.fileAnalyzed !== true || data.ruleActive !== true) {
    return "SCOPE_UNPROVEN";
  }
  if (!timestamp(data.startedAt) || !timestamp(data.completedAt) || data.startedAt < plan.windowStart ||
      data.completedAt < data.startedAt || data.completedAt > plan.asOf) return "STALE_ANALYSIS";
  if (data.scannerExitCode !== 0 || data.taskStatus !== "success" || data.complete !== true ||
      !inventory(data.otherFindings) || data.otherFindingCount !== data.otherFindings.length) return "ANALYSIS_INCOMPLETE";
  if (!["passed", "failed", "unknown"].includes(data.qualityGate)) return "INVALID_EVIDENCE";

  const { target } = data;
  const { original } = plan;
  if (!fields(target, "key", "rule", "filePath", "line", "occurrenceDigest", "status") || !identifier(target.key) ||
      target.rule !== original.rule || target.filePath !== original.filePath || target.line !== original.line ||
      target.occurrenceDigest !== original.occurrenceDigest || data.otherFindings.includes(original.occurrenceDigest)) {
    return "TARGET_MISMATCH";
  }
  if (baseline && target.status !== "open") return "BASELINE_NOT_REPRODUCED";
  if (target.status !== "open" && target.status !== "fixed") return "RESOLUTION_UNPROVEN";
}

function comparePair(plan: MockPlan, expected: Prepared, pair: MockEvidence): Unavailable | undefined {
  const { baseline, candidate } = pair;
  const problem = validateAnalysis(plan, expected, "baseline", baseline) ?? validateAnalysis(plan, expected, "candidate", candidate);
  if (problem) return problem;
  if (baseline.taskId === candidate.taskId || baseline.analysisId === candidate.analysisId ||
      candidate.analysisId === plan.original.analysisId || baseline.analysisId === plan.original.analysisId) {
    return "IDENTITY_MISMATCH";
  }
  if (candidate.startedAt < baseline.completedAt) return "STALE_ANALYSIS";
  // The reproduced key may differ from the original project's key, but must remain stable within the pair.
  if (candidate.target.key !== baseline.target.key) return "TARGET_MISMATCH";
}

function decision(target: "resolved" | "present", added: number, gate: MockAnalysis["qualityGate"]) {
  if (target === "present") return { outcome: "rejected", reason: "TARGET_PRESENT" } as const;
  if (added) return { outcome: "rejected", reason: "REGRESSION" } as const;
  if (gate === "failed") return { outcome: "rejected", reason: "GATE_FAILED" } as const;
  if (gate !== "passed") return { outcome: "unavailable", reason: "GATE_UNKNOWN" } as const;
  return { outcome: "would-pass", reason: "CLEAN_PAIR" } as const;
}

/** No I/O, ambient clock, production check or checkpoint conversion. Never echo an input verdict. */
export function evaluateMockSonar(plan: MockPlan, pair: MockEvidence): MockAssessment {
  const offline = { kind: "mock-sonar-assessment/v1", verified: false, externalConfirmation: false,
    repositoryChange: "not-assessed" } as const;
  let project: MockAssessment["project"] = "unavailable";
  const unavailable = (reason: Unavailable): MockAssessment => ({ ...offline, outcome: "unavailable", reason,
    project, target: "unknown", qualityGate: "unknown", newFindings: [] });
  try {
    const expected = prepareMockBinding(plan);
    if (!expected) return unavailable("INVALID_PLAN");
    if (!fields(pair, "kind", "project", "baseline", "candidate") || pair.kind !== "mock-sonar-pair/v1") {
      return unavailable("INVALID_EVIDENCE");
    }
    if (!validProject(plan, expected, pair.project)) return unavailable("PROJECT_EVIDENCE");
    project = "would-pass";
    const problem = comparePair(plan, expected, pair);
    if (problem) return unavailable(problem);

    const existing = new Set(pair.baseline.otherFindings);
    const newFindings = pair.candidate.otherFindings.filter(id => !existing.has(id)).sort(compareDigests);
    const target = pair.candidate.target.status === "fixed" ? "resolved" : "present";
    const qualityGate = pair.candidate.qualityGate;
    return { ...offline, ...decision(target, newFindings.length, qualityGate), project, target, qualityGate,
      newFindings, evidenceDigest: canonicalDigest(pair) };
  } catch {
    return unavailable("INVALID_EVIDENCE");
  }
}
