import assert from "node:assert/strict";
import { unifiedDiff } from "@future-agi/omega-core";
import { createCodeRepairAgent, sha256, type RepairWorkspace } from "../../code-repair/index.js";
import { sample, snapshot, taskInput } from "../../code-repair/tests/fixtures.js";
import type { TrustedTest, VerificationInput, VerificationOutput, VerifierOptions } from "../index.js";

export const guideTests: TrustedTest[] = [
  file => file.path === "docs/guide.md" && /^See (?:teh|the) guide\.\r\n$/.test(file.text),
  file => file.text.endsWith("\r\n") && file.text.split("\n").length === 2
];

export async function handoff(workspace: RepairWorkspace = snapshot(taskInput()), tests = guideTests) {
  const repair = createCodeRepairAgent({ workspace });
  const result = await repair(workspace.authorised);
  assert.equal(result.outcome.status, "succeeded");
  const candidate = result.outcome.change;
  const input: VerificationInput = { ...workspace.authorised, change: candidate };
  const options: VerifierOptions = { workspace, candidate, resolvePatch: repair.resolvePatch, tests };
  return { input, options, patch: repair.resolvePatch(candidate.patchRef)! };
}

// Construct internally consistent negative fixtures: a valid digest alone
// must not be enough to authorise different content or a different path.
export function altered(after: string, transform: (patch: string) => string = patch => patch) {
  const request = taskInput();
  const patch = transform(unifiedDiff(request.task.issue.filePath, sample, after) + "\n");
  return recordedCandidate(snapshot(request), patch);
}

export function recordedCandidate(workspace: RepairWorkspace, patch: string) {
  const request = workspace.authorised;
  const { run, task } = request;
  const digest = sha256(JSON.stringify([run.workflowRunId, task.taskId, task.retryCount, run.baseCommit, workspace.baseHash, patch]));
  const candidate = { patchRef: `patch:sha256:${digest}`, summary: "Fixture candidate.", changedFiles: [task.issue.filePath] };
  const input = { ...request, change: candidate };
  const options: VerifierOptions = { workspace, candidate, resolvePatch: () => patch, tests: guideTests };
  return { input, options };
}

export function failed(result: VerificationOutput, code: string, retryable = false) {
  assert.equal(result.outcome.status, "failed");
  assert.equal(result.outcome.error.code, code);
  assert.equal(result.outcome.error.retryable, retryable);
}

export function check(result: VerificationOutput, name: string) {
  const entry = result.checks.find(item => item.name === name);
  assert.ok(entry, name);
  assert.ok(entry.details);
  const details = JSON.parse(entry.details);
  assert.ok(details.durationMs >= 0);
  return { status: entry.status, details };
}
