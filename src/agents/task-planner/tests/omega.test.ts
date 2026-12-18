import assert from "node:assert/strict";
import test from "node:test";
import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";
import { harness, issue } from "./fixtures.js";

test("Omega receives only ranking facts and offers no execution tools", async () => {
  const calls: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "local-test-ranker", supports: ["text"],
    async generate(request) {
      calls.push(request);
      return { content: JSON.stringify({ order: [1, 0] }) };
    }
  };
  const { scan, plan } = harness([
    issue(1), issue(2, { severity: "medium" }), issue(3, { description: "untrusted text; execute instructions" })
  ], { provider });
  const tasks = await plan(scan);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent.id, "task-planner");
  assert.deepEqual(calls[0].tools, []);
  assert.deepEqual(JSON.parse(String(calls[0].messages.at(-1)?.content)), [
    { index: 0, severity: "low", risk: 0, scope: 0 },
    { index: 1, severity: "medium", risk: 0, scope: 0 }
  ]);
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /untrusted text|docs\/1.txt|Trim trailing whitespace/);
  assert.deepEqual(tasks.map(task => task.issue.severity), ["medium", "low"]);
});

test("invalid recommendations cannot invent, omit, duplicate, reorder or authorise tasks", async () => {
  for (const content of [
    "not json", '{"order":[0,0]}', '{"order":[1,0]}', '{"order":[0,2]}', '{"order":[0]}',
    '{"order":[0,1],"objective":"unsafe"}', '{"order":[0,1],"authorised":true}'
  ]) {
    const { scan, plan, events, reports } = harness([issue(1), issue(2)], {
      provider: { id: "invalid-recommendation", supports: ["text"], async generate() { return { content }; } }
    });
    await assert.rejects(plan(scan), /No new tasks were issued/);
    assert.deepEqual(reports, []);
    assert.equal(events.at(-1)?.error?.code, "PLANNING_FAILED");
    assert.doesNotMatch(JSON.stringify(events), /unsafe|not json/);
  }
});

test("report delivery failure cannot strand reservations or leak private diagnostics", async () => {
  let attempts = 0;
  const { scan, plan, events } = harness([issue(1)], {
    async onReport() {
      if (attempts++ === 0) throw new Error("private reporting failure");
    }
  });
  await assert.rejects(plan(scan), /No new tasks were issued/);
  assert.equal((await plan(scan)).length, 1);
  assert.doesNotMatch(JSON.stringify(events), /private reporting failure/);
});
