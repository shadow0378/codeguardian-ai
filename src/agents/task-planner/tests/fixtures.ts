import type { AgentExecutionEvent, RepositoryIssue, ScanResult } from "../../../types.js";
import { branches, history, offline, page, project, run } from "../../../integrations/sonarqube/fixtures/analysis.js";
import { createRepositoryScanner, type ScanEvidence } from "../../repository-scanner/index.js";
import { taskInput } from "../../code-repair/tests/fixtures.js";
import { createTaskPlanner, type PlannerOptions, type PlanningReport } from "../index.js";

/** Unit inputs are contract examples, not claimed SonarQube findings. */
export function issue(n: number, changes: Partial<RepositoryIssue> = {}): RepositoryIssue {
  return {
    issueId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    severity: "low", description: "Trim trailing whitespace", filePath: `docs/${n}.txt`,
    line: 1, detectedAt: run.startedAt, ...changes
  };
}

export function harness(issues: RepositoryIssue[], overrides: Partial<PlannerOptions> = {}) {
  const events: AgentExecutionEvent[] = [];
  const reports: PlanningReport[] = [];
  const scan: ScanResult = { run, issues };
  const evidence: ScanEvidence = {
    run, verification: "verified", revision: run.baseCommit, analyzedAt: run.startedAt, branch: "fixture",
    findings: issues.map(issue => ({ issue, key: issue.issueId, severity: issue.severity }))
  };
  const plan = createTaskPlanner({
    evidence, trustedLegacyDiagnostics: true,
    onEvent: event => events.push(event), onReport(report) { reports.push(report); }, ...overrides
  });
  return { events, reports, scan, evidence, plan };
}

// Reuse Agent 3's known good documentation case as an offline transport contract test only.
// This is NOT an assertion that SonarQube emits documentation typo diagnostics.
export function repairExample() {
  const { issue } = taskInput("docs/guide.md", "Fix documentation typo", 1).task;
  return {
    project, key: issue.issueId, component: `${project}:${issue.filePath}`, line: issue.line,
    message: issue.description, severity: "MINOR", creationDate: run.startedAt
  };
}

export async function scanOffline(rows: unknown[]) {
  let evidence: ScanEvidence | undefined;
  const scan = await createRepositoryScanner({
    ...offline(branches, history, page(rows), branches, history),
    onEvent() {}, onEvidence(value) { evidence = value; }
  })(run);
  if (!evidence) throw new Error("Missing scanner evidence.");
  return { scan, evidence };
}
