import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { authorizeRevision, scanBinding } from "../authorization.js";
import { startWorkflow, type RevisionApproval, type RevisionHost } from "../index.js";
import { checkIsolation } from "../revision.js";
import { approval, finding, policy, reviewedFixture, reviewedInput, runId, target } from "./revision-fixture.js";

test("one independent approval binds the entire attempt and the exact reviewed scanner record", async t => {
  const { options } = await reviewedFixture(t);
  const input = reviewedInput();
  const { run, task } = input;
  const { evidence } = approval({ input, challenge: randomUUID(), stage: "repair" });
  assert.equal(evidence.verification, "verified");
  const hash = scanBinding(input, evidence);
  assert.ok(hash);
  const authorize = (override: Partial<RevisionHost> = {}) => authorizeRevision({ ...options.revisionHost, ...override },
    input, target.branch, hash, undefined, new AbortController().signal);
  const grant = await authorize();
  assert.deepEqual(grant?.workspace.authorised, input);
  assert.deepEqual(grant?.offlineFixtureEvidence, evidence);
  for (const [name, change] of Object.entries<(value: RevisionApproval) => RevisionApproval | undefined>({
    missing: () => undefined,
    expired: value => ({ ...value, expiresAt: Date.now() - 1 }),
    unbounded: value => ({ ...value, expiresAt: Date.now() + 600_000 }),
    replay: value => ({ ...value, challenge: randomUUID() }),
    repository: value => ({ ...value, input: { run: { ...run, repository: "other/repo" }, task } }),
    revision: value => ({ ...value, input: { run: { ...run, baseCommit: "a".repeat(40) }, task } }),
    run: value => ({ ...value, input: { run: { ...run, workflowRunId: "elsewhere" }, task } }),
    trace: value => ({ ...value, input: { run: { ...run, traceId: "f".repeat(32) }, task } }),
    task: value => ({ ...value, input: { run, task: { ...task, taskId: randomUUID() } } }),
    attempt: value => ({ ...value, input: { run, task: { ...task, retryCount: 1 } } }),
    objective: value => ({ ...value, input: { run, task: { ...task, objective: "Trim trailing whitespace" } } }),
    path: value => ({ ...value, input: { run, task: { ...task, issue: { ...task.issue, filePath: "other.ts" } } } }),
    digest: value => ({ ...value, baseHash: "not-sha256" }),
    suite: value => ({ ...value, policy: { ...policy, suiteHash: "b".repeat(64) } }),
    sonar: value => ({ ...value, policy: { ...policy, requireSonar: true } }),
    branch: value => ({ ...value, evidence: { ...evidence, branch: "other" } }),
    stale: value => ({ ...value, evidence: { ...evidence, revision: "a".repeat(40) } }),
    key: value => ({ ...value, evidence: { ...evidence, findings: [{ ...finding, key: "other" }] } }),
    rule: value => ({ ...value, evidence: { ...evidence, findings: [{ ...finding, rule: "typescript:S1116" }] } }),
    issue: value => ({ ...value, evidence: { ...evidence, findings: [{ ...finding, issue: { ...task.issue, issueId: randomUUID() } }] } }),
    line: value => ({ ...value, evidence: { ...evidence, findings: [{ ...finding, issue: { ...task.issue, line: 2 } }] } }),
    ambiguous: value => ({ ...value, evidence: { ...evidence, findings: [finding, finding] } }),
    location: value => ({ ...value, evidence: { ...evidence, findings: [finding,
      { ...finding, key: "other", issue: { ...task.issue, issueId: randomUUID() } }] } })
  })) {
    await t.test(`reject ${name}`, async () => {
      assert.equal(await authorize({ async approve(request) { return change(approval(request)); } }), undefined);
    });
  }
  assert.equal(await authorize({ repository: "wrong/source" }), undefined);
  assert.equal(await authorize({ tests: [] }), undefined);
  assert.equal(await authorize({ policy: { ...policy, suiteHash: "" } }), undefined);
  const other = { ...task.issue, description: "Prefer Number.parseFloat over parseFloat." };
  assert.equal(scanBinding({ run, task: { ...task, issue: other } }, { ...evidence, findings: [{ ...finding, issue: other }] }), undefined);
});

test("a real verified offline scan and a planned S7773 task confer no authority", async t => {
  const { options, read, calls } = await reviewedFixture(t);
  const status = await startWorkflow(target, { ...options, revisionHost: { ...options.revisionHost,
    async approve() { return undefined; } } }, runId);
  assert.equal(status.status, "partial");
  assert.equal(calls.length, 5);
  assert.equal(status.attempts, 0);
  const { checkpoint, artifacts } = await read();
  assert.equal(checkpoint.tasks[0].error?.code, "AUTHORIZATION_REQUIRED");
  assert.deepEqual(artifacts, []);
});

test("revision grants cannot mix with legacy grants, live mode, the checkout or the run store", async t => {
  const { options, calls } = await reviewedFixture(t);
  await assert.rejects(startWorkflow(target, { ...options, async authorize() { return undefined; } }, runId), /one offline/);
  // No valid live transport or ambient credentials are needed to reject an invalid host configuration.
  await assert.rejects(startWorkflow(target, { ...options, mode: "live", transport: undefined,
    revisionHost: options.revisionHost as never }, runId), /one offline/);
  for (const root of [undefined, process.cwd(), options.revisionHost.objectRoot]) {
    await assert.rejects(checkIsolation(root, options.revisionHost.objectRoot), { code: "UNSAFE_WORKSPACE" });
  }
  await assert.rejects(checkIsolation(options.root, process.cwd()), { code: "UNSAFE_WORKSPACE" });
  assert.equal(calls.length, 0);
});
