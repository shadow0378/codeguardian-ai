import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentExecutionEvent, AgentOutput } from "../../types.js";
import { analysis, branch, branches, bug, history, offline, page, run, smell } from "../../integrations/sonarqube/fixtures/analysis.js";
import { createRepositoryScanner, type ScanEvidence } from "./index.js";

function harness(...responses: unknown[]) {
  const events: AgentExecutionEvent[] = [];
  const evidence: ScanEvidence[] = [];
  const source = offline(...responses);
  const scan = createRepositoryScanner({
    ...source,
    onEvent(event) { events.push(event); },
    onEvidence(value) { evidence.push(value); }
  });
  return { scan, events, evidence, source };
}

test("the Omega scanner returns only the shared contract and preserves workflow identity", async () => {
  const { scan, events, evidence, source } = harness(branches, history, page([smell, bug]), branches, history);
  const result: AgentOutput<"repository-scanner"> = await scan(run);
  assert.equal(result.run, run);
  assert.equal(result.issues.length, 2);
  assert.deepEqual(result, { run, issues: evidence[0].findings.map(finding => finding.issue) });
  assert.equal(evidence[0].verification, "verified");
  assert.equal(evidence[0].revision, run.baseCommit);
  assert.equal(evidence[0].findings[0].key, smell.key);
  assert.equal(source.calls.length, 5);
  assert.deepEqual(events.map(event => event.status), ["running", "succeeded"]);
  assert.equal(new Set(events.map(event => event.eventId)).size, events.length);
  for (const event of events) {
    assert.equal(event.workflowRunId, run.workflowRunId);
    assert.equal(event.traceId, run.traceId);
    assert.deepEqual(event.step, { agent: "repository-scanner" });
    assert.equal(new Date(event.timestamp).toISOString(), event.timestamp);
  }
  assert.ok(!JSON.stringify({ events, evidence, result }).includes(source.transport.env.SONAR_TOKEN!));
});

test("a verified empty scan succeeds without inventing issues", async () => {
  const { scan, events, evidence } = harness(branches, history, page([]), branches, history);
  assert.deepEqual(await scan(run), { run, issues: [] });
  assert.equal(events.at(-1)?.status, "succeeded");
  assert.equal(evidence[0].verification, "verified");
});

test("missing SHA retains report-only findings and a morning-report error, never a repair input", async () => {
  const short = { branches: [{ name: branch, type: "SHORT", analysisDate: run.startedAt }] };
  const missing = { analyses: [{ ...analysis, revision: undefined }] };
  for (const args of [[short, page([smell]), short], [branches, missing, page([smell]), branches, missing]]) {
    const { scan, events, evidence } = harness(...args);
    assert.deepEqual(await scan(run), { run, issues: [] });
    const record = evidence[0];
    assert.equal(record.verification, "unverified");
    assert.equal(record.revision, null);
    assert.equal(record.findings[0].issue.description, smell.message);
    assert.equal(record.morningReport.errors[0].code, "REVISION_UNVERIFIED");
    assert.match(record.morningReport.summary, /no analysis commit SHA/);
    assert.deepEqual(events.map(event => event.status), ["running", "waiting"]);
    assert.deepEqual(events[1].error, record.morningReport.errors[0]);
  }
});

test("a transient service failure emits a retry event, not a second scan", async () => {
  const busy = new Response(null, { status: 503, headers: { "Retry-After": "0" } });
  const { scan, events } = harness(busy, branches, history, page([bug]), branches, history);
  assert.equal((await scan(run)).issues.length, 1);
  assert.deepEqual(events.map(event => event.status), ["running", "retrying", "succeeded"]);
  assert.equal(events[1].error?.code, "UNAVAILABLE");
});

test("stale analysis fails without forwarding findings or querying issues", async () => {
  const stale = { analyses: [{ ...analysis, revision: "b".repeat(40) }] };
  const { scan, source, events, evidence } = harness(branches, stale);
  await assert.rejects(scan(run), { code: "STALE_ANALYSIS" });
  assert.equal(source.calls.length, 2);
  assert.deepEqual(events.map(event => event.status), ["running", "failed"]);
  assert.equal(events[1].error?.code, "STALE_ANALYSIS");
  assert.deepEqual(evidence, []);
});

test("a failed second page produces no partial result or sensitive error text", async () => {
  const { scan, source, events, evidence } = harness(
    branches, history, page([smell], 1, 2, 1), new Response("upstream details", { status: 401 })
  );
  await assert.rejects(scan(run), { code: "UNAUTHORIZED" });
  assert.equal(source.calls.length, 4);
  assert.deepEqual(evidence, []);
  assert.equal(events.at(-1)?.error?.code, "UNAUTHORIZED");
  assert.ok(!JSON.stringify(events).includes("upstream details"));
});

test("missing credentials cause an explicit failure before any request, not a fixture fallback", async () => {
  const { scan, events, source, evidence } = harness();
  delete source.transport.env.SONAR_TOKEN;
  await assert.rejects(scan(run), { code: "CONFIGURATION" });
  assert.equal(events.at(-1)?.error?.code, "CONFIGURATION");
  assert.deepEqual(source.calls, []);
  assert.deepEqual(evidence, []);
});
