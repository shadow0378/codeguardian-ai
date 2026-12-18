import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { AgentWorkflowRunner, OmegaRuntime, type AgentWorkflow } from "@future-agi/omega-core";
import type { AgentExecutionEvent, VerificationResult } from "../../../types.js";
import { sample, withSample } from "../../code-repair/tests/fixtures.js";
import { createQualityVerifier, qualityVerifierRegistry } from "../index.js";
import { check, failed, handoff } from "./fixtures.js";

const workflow: AgentWorkflow = {
  id: "verify-test", name: "Isolated Quality Verifier", entryNodeIds: ["verify"], outputNodeId: "verify",
  nodes: [{ id: "verify", kind: "tool", label: "Verify repair", config: { tool: "quality_verifier" } }], edges: []
};

test("real Code Repair → Quality Verifier through Omega checks the patch and preserves the source", () =>
  withSample(async ({ workspace, file }) => {
    const cwd = process.cwd();
    const events: AgentExecutionEvent[] = [];
    const { input, options } = await handoff(workspace);
    const seen: string[] = [];
    const verify = createQualityVerifier({ ...options, onEvent: event => events.push(event), tests: [
      snapshot => { seen.push(snapshot.text); return snapshot.text === "See the guide.\r\n"; }
    ] });
    const runtime = new OmegaRuntime({ tools: qualityVerifierRegistry(verify) });
    const runner = new AgentWorkflowRunner({ runtime, journal: false });
    const run = await runner.run(workflow, { input: JSON.parse(JSON.stringify(input)) });
    assert.equal(run.status, "succeeded", run.steps[0]?.error);
    assert.ok(run.steps[0].toolResult?.ok);
    const result: VerificationResult = JSON.parse(JSON.stringify(run.steps[0].toolResult.content));
    assert.equal(result.outcome.status, "succeeded", JSON.stringify(result));
    assert.deepEqual(Object.keys(result).sort(), ["checks", "endedAt", "outcome", "patchRef", "retryCount", "startedAt", "taskId"]);
    assert.equal(result.patchRef, input.change.patchRef);
    assert.equal(result.taskId, input.task.taskId);
    assert.equal(result.retryCount, input.task.retryCount);
    assert.deepEqual(seen, [sample, "See the guide.\r\n"]);
    assert.equal(check(result, "sonarqube").status, "skipped");
    assert.equal(check(result, "typescript").status, "skipped");
    for (const item of result.checks) assert.ok(check(result, item.name).details.durationMs >= 0);
    assert.deepEqual(events.map(e => e.status), ["running", "succeeded"]);
    for (const event of events) {
      assert.equal(event.traceId, input.run.traceId);
      assert.equal(event.workflowRunId, input.run.workflowRunId);
      assert.deepEqual(event.step, { agent: "quality-verifier", taskId: input.task.taskId, retryCount: 0 });
    }
    assert.equal(await readFile(file, "utf8"), sample);
    assert.equal(process.cwd(), cwd);
  }));

test("a genuine candidate is rejected if the resolved artifact was substituted", () =>
  withSample(async ({ workspace, file }) => {
    const { input, options, patch } = await handoff(workspace);
    const verify = createQualityVerifier({ ...options, resolvePatch: () => patch.replace("+See the", "+Delete the") });
    failed(await verify(input), "INVALID_PATCH");
    assert.equal(await readFile(file, "utf8"), sample);
  }));

test("Omega rejects missing change and untrusted command or task fields", async () => {
  const { input, options } = await handoff();
  const runtime = new OmegaRuntime({ tools: qualityVerifierRegistry(createQualityVerifier(options)) });
  const runner = new AgentWorkflowRunner({ runtime, journal: false });
  for (const malformed of [options.workspace.authorised, { ...input, command: "forbidden" },
    { ...input, task: { ...input.task, maxRetries: -1 } }]) {
    const run = await runner.run(workflow, { input: JSON.parse(JSON.stringify(malformed)) });
    assert.equal(run.status, "failed");
  }
});
