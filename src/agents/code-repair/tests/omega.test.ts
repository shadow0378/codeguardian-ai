import assert from "node:assert/strict";
import test from "node:test";
import { AgentWorkflowRunner, OmegaRuntime, type AgentWorkflow } from "@future-agi/omega-core";
import { codeRepairRegistry, createCodeRepairAgent } from "../index.js";
import { sample, snapshot, taskInput, withSample } from "./fixtures.js";

const workflow: AgentWorkflow = {
  id: "repair-test", name: "Isolated Code Repair", entryNodeIds: ["repair"], outputNodeId: "repair",
  nodes: [{ id: "repair", kind: "tool", label: "Propose patch", config: { tool: "code_repair" } }],
  edges: []
};

function runnerFor(repair: ReturnType<typeof createCodeRepairAgent>) {
  const runtime = new OmegaRuntime({ tools: codeRepairRegistry(repair) });
  assert.equal(runtime.tools.get("code_repair")?.name, "code_repair");
  return new AgentWorkflowRunner({ runtime, journal: false });
}

test("Omega tool node returns RepairResult as content, not a verification decision", () =>
  withSample(async ({ input, workspace }) => {
    const repair = createCodeRepairAgent({ workspace });
    const runner = runnerFor(repair);
    const run = await runner.run(workflow, { input: JSON.parse(JSON.stringify(input)) });
    assert.equal(run.status, "succeeded", run.steps[0]?.error);
    const toolResult = run.steps[0].toolResult;
    assert.ok(toolResult?.ok);
    const expected = await repair(input);
    assert.equal(expected.outcome.status, "succeeded");
    assert.deepEqual(toolResult.content, expected);
    assert.deepEqual(run.output, toolResult);
    assert.doesNotMatch(JSON.stringify(run.output), /verified|checks|commitRef/);
    assert.ok(repair.resolvePatch(expected.outcome.change.patchRef));
  }));

test("Omega rejects malformed nested fields, missing data, and extra authority before execution", async () => {
  const input = taskInput();
  let reads = 0;
  const repair = createCodeRepairAgent({ workspace: { ...snapshot(input), async read() {
    reads++;
    return Buffer.from(sample);
  } } });
  const runner = runnerFor(repair);
  for (const malformed of [
    { task: input.task }, { ...input, root: "other" },
    { ...input, task: { ...input.task, retryCount: -1 } },
    { ...input, task: { ...input.task, taskId: "invalid" } },
    { ...input, task: { ...input.task, issue: { ...input.task.issue, line: 0 } } }
  ]) {
    const run = await runner.run(workflow, { input: JSON.parse(JSON.stringify(malformed)) });
    assert.equal(run.status, "failed");
  }
  assert.equal(reads, 0);
});

test("a valid Omega invocation can return a structured repair failure", async () => {
  const input = taskInput("doc.md", "Rewrite all logic");
  const repair = createCodeRepairAgent({ workspace: snapshot(input) });
  const run = await runnerFor(repair).run(workflow, { input: JSON.parse(JSON.stringify(input)) });
  const result = await repair(input);
  assert.equal(result.outcome.status, "failed");
  assert.equal(result.outcome.error.code, "UNSUPPORTED_TASK");
  assert.deepEqual(run.steps[0].toolResult?.content, result);
});
