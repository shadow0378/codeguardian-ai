import assert from "node:assert/strict";
import test from "node:test";
import type { AgentExecutionEvent, AgentOutput, WorkflowCheckpoint } from "../../../types.js";
import { createMorningReportGenerator } from "../index.js";
import { change, channels, checkpoint, event, now, problem, repair, task, verification } from "./fixtures.js";

test("returns exactly MorningReport, emits run-scoped events and does not mutate the checkpoint", async () => {
  const input = checkpoint();
  const original = structuredClone(input);
  const events: AgentExecutionEvent[] = [];
  const generate = createMorningReportGenerator({ now, onEvent: value => events.push(value) });
  const report: AgentOutput<"morning-report-generator"> = await generate(input);
  assert.deepEqual(Object.keys(report).sort(), ["errors", "generatedAt", "nextSteps", "run", "summary", "unresolved", "verified"]);
  assert.deepEqual(report.run, input.run);
  assert.equal(report.generatedAt, now().toISOString());
  assert.deepEqual(report.verified, [{ taskId: task.taskId, retryCount: 0, ...change }]);
  assert.deepEqual(report.unresolved, []);
  assert.deepEqual(events.map(e => e.status), ["running", "succeeded"]);
  assert.notEqual(events[0].eventId, events[1].eventId);
  for (const item of events) {
    assert.equal(item.workflowRunId, input.run.workflowRunId);
    assert.equal(item.traceId, input.run.traceId);
    assert.deepEqual(item.step, { agent: "morning-report-generator" });
  }
  assert.deepEqual(input, original);
  assert.deepEqual(await generate(input), report);
});

const empty = { tasks: [], repairs: [], verifications: [], issues: [] };

test("empty and partial checkpoints report recorded evidence, not a clean scan or invented rates", async () => {
  const { dashboard, output } = await channels(checkpoint(empty));
  assert.equal(dashboard.metrics.tasks, 0);
  assert.equal(dashboard.metrics.elapsedToCheckpointMs, 60000);
  assert.deepEqual(dashboard.activity, []);
  assert.doesNotMatch(output.summary, /100%|clean|all passed/i);
  const withheld = event(1, "waiting", { code: "REVISION_UNVERIFIED", retryable: false, message: "Revision unavailable." });
  const partial = await channels(checkpoint({ ...empty, phase: "waiting", events: [withheld] }));
  assert.equal(partial.output.errors[0].code, "REVISION_UNVERIFIED");
  assert.match(partial.output.summary, /Partial/);
  assert.match(partial.output.nextSteps.join(" "), /scan revision/);
  assert.equal(partial.dashboard.metrics.verified, 0);
});

test("an unplanned finding is not counted as a repair task", async () => {
  const { dashboard, output } = await channels(checkpoint({ ...empty, issues: [task.issue] }));
  assert.equal(dashboard.metrics.unplanned, 1);
  assert.equal(output.unresolved.length, 0);
  assert.match(output.nextSteps.join(" "), /without a task/);
});

for (const status of ["pending", "running", "retrying", "skipped", "waiting", "failed"] as const) {
  test(`${status} tasks remain unresolved even with a successful step`, async () => {
    const { output } = await channels(checkpoint({ tasks: [{ ...task, status }] }));
    assert.equal(output.unresolved[0].status, status);
    assert.equal(output.verified.length, 0);
  });
}

const preview = change.patchRef.replace("patch:", "preview:");
const wrong = { ...verification, patchRef: "another-patch" };
const cases: [string, Partial<WorkflowCheckpoint>][] = [
  ["missing repair", { repairs: [] }], ["missing verification", { verifications: [] }],
  ["unmatched issue", { issues: [] }],
  ["contradictory failure event", { events: [{ ...event(1, "failed"), step: { agent: "quality-verifier", taskId: task.taskId, retryCount: 0 } }] }],
  ["verification predates repair", { verifications: [{ ...verification, endedAt: verification.startedAt }] }],
  ["wrong patch", { verifications: [wrong] }], ["conflicting records", { verifications: [verification, wrong] }],
  ["older attempt", { tasks: [{ ...task, retryCount: 1 }] }],
  ["failed repair", { repairs: [{ ...repair, outcome: { status: "failed", error: problem } }] }],
  ["failed verification", { verifications: [{ ...verification, outcome: { status: "failed", error: problem } }] }],
  ["preview", { repairs: [{ ...repair, outcome: { status: "succeeded", change: { ...change, patchRef: preview } } }],
    verifications: [{ ...verification, patchRef: preview }] }],
  ["empty checks", { verifications: [{ ...verification, checks: [] }] }],
  ["failed check", { verifications: [{ ...verification, checks: [...verification.checks, { name: "extra", status: "failed" }] }] }],
  ["required skip", { verifications: [{ ...verification, checks: [...verification.checks,
    { name: "sonarqube", status: "skipped", details: '{"required":true}' }] }] }],
  ["undocumented skip", { verifications: [{ ...verification, checks: [...verification.checks,
    { name: "other", status: "skipped", details: "not JSON" }] }] }]
];
for (const [name, overrides] of cases) {
  test(`${name} cannot produce a verified fix`, async () => {
    const { output } = await channels(checkpoint(overrides));
    assert.equal(output.verified.length, 0);
    assert.equal(output.unresolved.length, 1);
    assert.ok(output.errors.some(e => e.code === "EVIDENCE_MISMATCH"));
  });
}

test("an explicitly optional skipped check is not counted as a passed quality gate", async () => {
  const checks = [...verification.checks, { name: "sonarqube", status: "skipped" as const, details: '{"required":false}' }];
  const { output, email } = await channels(checkpoint({ verifications: [{ ...verification, checks }] }));
  assert.equal(output.verified.length, 1);
  assert.doesNotMatch(email.text, /quality gate passed/i);
});

test("replays are deduplicated and waiting, service retries and recovery are distinct", async () => {
  const retry = event(1, "retrying", problem);
  const { dashboard } = await channels(checkpoint({ events: [event(4, "running"), retry, event(3, "waiting"), retry],
    repairs: [repair, repair], verifications: [verification, verification] }));
  assert.equal(dashboard.metrics.repairAttempts, 1);
  assert.equal(dashboard.metrics.verificationAttempts, 1);
  assert.equal(dashboard.metrics.retryEvents, 1);
  assert.equal(dashboard.metrics.taskRetries, 0);
  assert.equal(dashboard.activity[0].events, 3);
  assert.equal(dashboard.recovery.resumptions.length, 1);
  assert.equal(dashboard.recovery.recovered.length, 0);
});

test("do not recommend retries beyond the recorded budget or count an error three times", async () => {
  const step = { agent: "code-repair" as const, taskId: task.taskId, retryCount: 0 };
  const input = checkpoint({ tasks: [{ ...task, status: "failed", maxRetries: 0, error: problem }],
    repairs: [{ ...repair, outcome: { status: "failed", error: problem } }], verifications: [],
    events: [{ ...event(1, "failed", problem), step }] });
  const { output } = await channels(input);
  assert.equal(output.errors.length, 1);
  assert.doesNotMatch(output.nextSteps.join(" "), /retrying/);
});

test("reject malformed, mixed-run and ambiguous identity data without emitting drafts", async () => {
  let count = 0;
  const generate = createMorningReportGenerator({ onReport() { count++; } });
  for (const input of [checkpoint({ tasks: [task, task] }), checkpoint({ events: [{ ...event(1, "running"), traceId: "foreign" }] }),
    checkpoint({ events: [event(1, "running"), event(1, "failed")] }), checkpoint({ createdAt: "yesterday" }),
    checkpoint({ tasks: [], issues: [] }), checkpoint({ nextStep: { agent: "quality-verifier", taskId: task.taskId, retryCount: 9 } })]) {
    await assert.rejects(generate(input), /checkpoint/);
  }
  assert.equal(count, 0);
});
