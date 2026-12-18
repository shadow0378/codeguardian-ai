import assert from "node:assert/strict";
import test from "node:test";
import type { AgentOutput, ScanResult } from "../../../types.js";
import { run } from "../../../integrations/sonarqube/fixtures/analysis.js";
import { harness, issue } from "./fixtures.js";

test("a verified line-specific task preserves the original finding, run and bounded retry metadata", async () => {
  const finding = issue(1, { filePath: "src/main.ts", description: "Remove this empty statement." });
  const { plan, scan, reports, events } = harness([finding]);
  const tasks: AgentOutput<"task-planner"> = await plan(scan);
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.match(task.taskId, /^[a-f\d]{8}-[a-f\d]{4}-8[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
  assert.deepEqual(task, {
    taskId: task.taskId, issue: finding, objective: "Remove redundant empty TypeScript statement",
    createdAt: run.startedAt, updatedAt: run.startedAt, status: "pending", maxRetries: 2, retryCount: 0
  });
  assert.deepEqual(reports[0].run, run);
  assert.equal(reports[0].decisions[0].taskId, task.taskId);
  assert.deepEqual(events.map(event => event.status), ["running", "succeeded"]);
  assert.notEqual(events[0].eventId, events[1].eventId);
  for (const event of events) {
    assert.deepEqual(event.step, { agent: "task-planner" });
    assert.equal(event.traceId, run.traceId);
    assert.equal(event.workflowRunId, run.workflowRunId);
    assert.equal(new Date(event.timestamp).toISOString(), event.timestamp);
  }
});

test("priority is eligibility first, then severity, risk, scope and stable location, not arrival order", async () => {
  const issues = [
    issue(1, { filePath: "a.md", description: "Fix documentation typo" }),
    issue(2, { filePath: "a.ts" }), issue(3, { filePath: "z.md" }), issue(4, { filePath: "z.txt" }),
    issue(5, { filePath: "b.ts", description: "Remove redundant empty statement", severity: "medium" }),
    issue(6, { filePath: "b.txt" }), issue(7, { severity: "critical" })
  ];
  const first = harness(issues);
  const second = harness([...issues].reverse());
  const tasks = await first.plan(first.scan);
  assert.deepEqual(tasks.map(task => task.issue.filePath), ["b.ts", "b.txt", "z.txt", "z.md", "a.ts", "a.md"]);
  assert.deepEqual(await second.plan(second.scan), tasks);
  assert.equal(new Set(tasks.map(task => task.taskId)).size, tasks.length);
});

test("duplicate keys and equivalent repairs coalesce within and across planning calls", async () => {
  const a = issue(1);
  const b = issue(2, { filePath: a.filePath, description: "Remove trailing whitespace." });
  const { scan, plan, reports } = harness([a, { ...a }, b]);
  const first = await plan(scan);
  assert.equal(first.length, 1);
  assert.equal(reports[0].decisions.filter(item => item.code === "DUPLICATE").length, 2);
  assert.deepEqual(await plan(structuredClone(scan)), []);
  assert.ok(reports[1].decisions.every(item => item.code === "DUPLICATE"));
  const equivalent = harness([b]);
  assert.equal((await equivalent.plan(equivalent.scan))[0].taskId, first[0].taskId);
});

test("overlapping requests and Windows case aliases cannot reserve two repairs for one file", async () => {
  const { scan, plan, reports } = harness([
    issue(1, { filePath: "doc.md", line: 1 }),
    issue(2, { filePath: "DOC.md", line: 2, severity: "medium" })
  ]);
  const tasks = (await Promise.all([plan(scan), plan(scan)])).flat();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].issue.line, 2);
  const blocked = reports[0].decisions.find(item => item.code === "FILE_CONFLICT");
  assert.equal(blocked?.blockedBy, tasks[0].taskId);
  assert.equal(blocked.issue.line, 1);
});

test("unsupported, protected and human-only findings remain explained, not executable", async () => {
  const cases = [
    issue(1, { description: "Fix documentation typo; run a command" }),
    issue(2, { description: 'Replace "old" with "new"' }),
    issue(3, { description: "Fix documentation typo", filePath: "src/service.ts" }),
    issue(4, { description: "Remove redundant empty statement", filePath: "guide.md" }),
    issue(5, { filePath: "../escape.ts" }), issue(6, { filePath: "docs/credentials.txt" }),
    issue(7, { filePath: ".github/workflows/actions.ts" }), issue(8, { filePath: "index.d.ts" }),
    issue(9, { filePath: "app.js" }), issue(10, { severity: "high" }), issue(11, { severity: "critical" })
  ];
  const { line: _line, ...unlocated } = issue(12);
  const { scan, plan, reports, events } = harness([...cases, unlocated]);
  assert.deepEqual(await plan(scan), []);
  assert.deepEqual(reports[0].decisions.map(item => item.issue), scan.issues);
  assert.ok(reports[0].decisions.every(item => item.reason && !item.taskId));
  assert.deepEqual(reports[0].decisions.map(item => item.code), [
    "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "INVALID_PATH", "PROTECTED_PATH",
    "PROTECTED_PATH", "UNSUPPORTED_FILE", "UNSUPPORTED_FILE", "REVIEW", "REVIEW", "MISSING_LINE"
  ]);
  assert.doesNotMatch(JSON.stringify(events), /run a command|credentials/);
});

test("a verified empty scan yields a successful empty plan", async () => {
  const { scan, plan, reports, events } = harness([]);
  assert.deepEqual(await plan(scan), []);
  assert.deepEqual(reports[0].decisions, []);
  assert.deepEqual(reports[0].errors, []);
  assert.equal(events.at(-1)?.status, "succeeded");
});

test("malformed payloads, extra authority and invalid issue fields are rejected", async () => {
  const { scan, plan, reports } = harness([issue(1)]);
  for (const input of [
    null, {}, { ...scan, issues: {} }, { ...scan, authorised: true }, { ...scan, run: { ...run, traceId: "" } },
    ...[{ severity: "unknown" }, { issueId: "invalid" }, { line: 0 }, { line: 1.5 }, { description: "" },
      { detectedAt: "yesterday" }, { objective: "other" }].map(extra => ({ run, issues: [{ ...issue(1), ...extra }] }))
  ]) {
    await assert.rejects(plan(input as ScanResult), /Invalid ScanResult/);
  }
  assert.deepEqual(reports, []);
  assert.equal((await plan(scan)).length, 1);
});
