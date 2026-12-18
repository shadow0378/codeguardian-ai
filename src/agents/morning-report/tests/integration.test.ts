import assert from "node:assert/strict";
import test from "node:test";
import { AgentWorkflowRunner, OmegaRuntime, type AgentWorkflow } from "@future-agi/omega-core";
import { createMorningReportGenerator, morningReportRegistry, type ReportChannels } from "../index.js";
import { checkpoint, now, offlineCheckpoint } from "./fixtures.js";

const workflow: AgentWorkflow = {
  id: "morning-test", name: "Offline morning report", entryNodeIds: ["draft"], outputNodeId: "draft",
  nodes: [{ id: "draft", kind: "tool", label: "Prepare drafts", config: { tool: "morning_report_generator" } }], edges: []
};

test("real offline Scanner → Planner → Repair → Verifier checkpoint reaches Agent 5 via Omega", async () => {
  const input = await offlineCheckpoint();
  assert.equal(input.tasks.length, 2);
  assert.deepEqual(Object.fromEntries(input.tasks.map(task => [task.issue.filePath, task.objective])), {
    "src/value.ts": "Remove redundant empty TypeScript statement",
    "src/other.ts": "Trim trailing whitespace"
  });
  assert.equal(input.verifications[0].checks.find(check => check.name === "typescript")?.status, "passed");
  const drafts: ReportChannels[] = [];
  const generate = createMorningReportGenerator({ onReport(value) { drafts.push(value); } });
  const runtime = new OmegaRuntime({ tools: morningReportRegistry(generate) });
  const runner = new AgentWorkflowRunner({ runtime, journal: false });
  const run = await runner.run(workflow, { input: JSON.parse(JSON.stringify(input)) });
  assert.equal(run.status, "succeeded", run.steps[0]?.error);
  assert.equal(drafts.length, 1);
  const { dashboard, email } = drafts[0];
  assert.deepEqual(run.steps[0].toolResult?.content, dashboard.report);
  assert.equal(dashboard.metrics.verified, 1);
  assert.equal(dashboard.metrics.unresolved, 1);
  assert.equal(dashboard.metrics.repairAttempts, 3);
  assert.equal(dashboard.metrics.verificationAttempts, 1);
  assert.equal(dashboard.metrics.taskRetries, 1);
  assert.equal(dashboard.recovery.recovered.length, 1);
  assert.equal(dashboard.report.verified[0].patchRef, input.verifications[0].patchRef);
  assert.deepEqual(dashboard.report.verified[0].changedFiles, ["src/value.ts"]);
  assert.equal(dashboard.report.unresolved[0].issue.filePath, "src/other.ts");
  assert.deepEqual(dashboard.activity.map(a => a.agent).sort(), ["code-repair", "quality-verifier", "repository-scanner", "task-planner"]);
  for (const body of [email.html, email.text]) {
    for (const field of ["src/value.ts", "src/other.ts", "WORKSPACE_BUSY", "NO_MATCH", "verified on attempt 2"]) {
      assert.ok(body.includes(field), field);
    }
  }
});

test("Omega refuses malformed or extra input before preparing drafts", async () => {
  let calls = 0;
  const generate = createMorningReportGenerator({ now, onReport() { calls++; } });
  const runtime = new OmegaRuntime({ tools: morningReportRegistry(generate) });
  const runner = new AgentWorkflowRunner({ runtime, journal: false });
  for (const input of [{}, { ...checkpoint(), deliverTo: "forbidden" }, { ...checkpoint(), tasks: [{ retryCount: -1 }] }]) {
    const result = await runner.run(workflow, { input: JSON.parse(JSON.stringify(input)) });
    assert.equal(result.status, "failed");
  }
  assert.equal(calls, 0);
});
