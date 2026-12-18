import type { UUID } from "node:crypto";
import type { AgentExecutionEvent, ExecutionError, MaintenanceTask, RepairCandidate, RepairResult,
  VerificationResult, WorkflowCheckpoint } from "../../../types.js";
import { branches, history, offline, page, project, run } from "../../../integrations/sonarqube/fixtures/analysis.js";
import { createRepositoryScanner, type ScanEvidence } from "../../repository-scanner/index.js";
import { createTaskPlanner } from "../../task-planner/index.js";
import { issue } from "../../task-planner/tests/fixtures.js";
import { createCodeRepairAgent } from "../../code-repair/index.js";
import { snapshot } from "../../code-repair/tests/fixtures.js";
import { createQualityVerifier } from "../../quality-verifier/index.js";
import { createMorningReportGenerator, type ReportChannels } from "../index.js";

export const now = () => new Date("2026-01-05T00:01:00.000Z");
export const problem: ExecutionError = { code: "TIMEOUT", retryable: true, message: "Repair deadline exceeded." };
const uuid = (n: number): UUID => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const task: MaintenanceTask = {
  issue: issue(1), taskId: uuid(1), retryCount: 0, maxRetries: 2, objective: "Trim trailing whitespace",
  status: "succeeded", createdAt: run.startedAt, updatedAt: now().toISOString()
};
export const change: RepairCandidate = {
  patchRef: `patch:sha256:${"b".repeat(64)}`, changedFiles: [task.issue.filePath], summary: "Removed trailing whitespace."
};
const attempt = { taskId: task.taskId, retryCount: 0, startedAt: run.startedAt, endedAt: now().toISOString() };
export const repair: RepairResult = { ...attempt, outcome: { status: "succeeded", change } };
export const verification: VerificationResult = {
  ...attempt, patchRef: change.patchRef, outcome: { status: "succeeded" },
  checks: ["identity", "file-scope", "base-snapshot", "patch-integrity", "expected-change", "formatting", "automated-tests", "regression"]
    .map(name => ({ name, status: "passed" as const }))
};
export function event(n: number, status: AgentExecutionEvent["status"], error?: ExecutionError): AgentExecutionEvent {
  return { eventId: uuid(n + 20), workflowRunId: run.workflowRunId, traceId: run.traceId,
    timestamp: new Date(Date.parse(run.startedAt) + n * 1000).toISOString(), step: { agent: "repository-scanner" },
    status, message: "Private log text", ...(error && { error }) };
}
export function checkpoint(overrides: Partial<WorkflowCheckpoint> = {}): WorkflowCheckpoint {
  return { id: "fixture-1", phase: "finished", createdAt: now().toISOString(), run, nextStep: null,
    issues: [task.issue], tasks: [task], repairs: [repair], verifications: [verification], events: [], ...overrides };
}
export async function channels(input: WorkflowCheckpoint) {
  let result!: ReportChannels;
  const output = await createMorningReportGenerator({ now, onReport(value) { result = value; } })(input);
  return { ...result, output };
}

/** Offline test host: feed simulated diagnostics through the real four agents.
 * A one-time busy snapshot exercises a genuine retry; the second file has no eligible edit. */
export async function offlineCheckpoint(): Promise<WorkflowCheckpoint> {
  const events: AgentExecutionEvent[] = [];
  const onEvent = (e: AgentExecutionEvent) => events.push(e);
  const rows = [
    { key: "offline-extra-semi", rule: "typescript:S1116", component: `${project}:src/value.ts`,
      message: "Extra semicolon", severity: "MINOR", line: 1, creationDate: run.startedAt },
    { key: "offline-comment-space", rule: "typescript:S1131", component: `${project}:src/other.ts`,
      message: "Whitespace at end of line", severity: "MINOR", line: 1, creationDate: run.startedAt }
  ];
  const transport = offline(branches, history, page(rows), branches, history);
  let evidence: ScanEvidence | undefined;
  const scan = await createRepositoryScanner({ ...transport, onEvent, onEvidence(value) { evidence = value; } })(
    { ...run, startedAt: new Date().toISOString() });
  const planned = await createTaskPlanner({ evidence, onEvent, onReport() {} })(scan);
  const tasks: MaintenanceTask[] = [];
  const repairs: RepairResult[] = [];
  const verifications: VerificationResult[] = [];
  for (const original of planned) {
    const valueFile = original.issue.filePath === "src/value.ts";
    let busy = valueFile;
    // S1131 is plannable, but Agent 3 trims only terminated declarations, not comments.
    const source = valueFile ? "const value: number = 1;;\n" : "// Keep this comment.  \n";
    const base = snapshot({ run: scan.run, task: original }, source);
    const fix = createCodeRepairAgent({ onEvent, workspace: { ...base, async read(signal) {
      if (busy) {
        busy = false;
        throw Object.assign(new Error("Offline fixture"), { code: "EBUSY" });
      }
      return base.read(signal);
    } } });
    let input = base.authorised;
    let result = await fix(input);
    repairs.push(result);
    if (result.outcome.status === "failed" && result.outcome.error.retryable && original.maxRetries > 0) {
      input = { run: scan.run, task: { ...original, retryCount: 1, status: "retrying" } };
      result = await fix(input);
      repairs.push(result);
    }
    if (result.outcome.status === "failed") {
      tasks.push({ ...input.task, status: "failed", error: result.outcome.error, updatedAt: result.endedAt });
      continue;
    }
    const candidate = result.outcome.change;
    const verify = createQualityVerifier({ workspace: { ...base, authorised: input }, candidate,
      resolvePatch: fix.resolvePatch, tests: [file => file.path === "src/value.ts" && file.text === "const value: number = 1;\n"], onEvent });
    const checked = await verify({ ...input, change: candidate });
    verifications.push(checked);
    tasks.push({ ...input.task, status: checked.outcome.status, updatedAt: checked.endedAt,
      ...(checked.outcome.status === "failed" && { error: checked.outcome.error }) });
  }
  return { ...scan, tasks, repairs, verifications, events, phase: "finished", nextStep: null,
    id: "offline-demo", createdAt: new Date().toISOString() };
}
