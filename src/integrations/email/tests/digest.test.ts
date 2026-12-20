import assert from "node:assert/strict";
import test from "node:test";
import { checkpoint, event, offlineCheckpoint, problem, repair, task, verification } from "../../../agents/morning-report/tests/fixtures.js";
import { issue } from "../../../agents/task-planner/tests/fixtures.js";
import { composeDigest } from "../digest.js";
import { report } from "./fixtures.js";

test("preserve both drafts, escape additions and include only evidence-backed GitHub and dashboard links", async () => {
  const base = checkpoint();
  const input = await report({ ...base, run: { ...base.run, repository: "https://github.com/team/project.git" } });
  const draft = composeDigest({ ...input, branch: '<img src=x onerror="bad"> & test', completedAt: base.createdAt },
    "https://dashboard.test.invalid/view?run=1&repo=2");
  assert.ok(draft.text.includes(input.channels.email.text));
  assert.match(draft.html, /@media only screen/);
  assert.match(draft.html, /&lt;img src=x onerror=&quot;bad&quot;&gt; &amp; test/);
  assert.doesNotMatch(draft.html, /<img|<script/);
  assert.match(draft.html, /run=1&amp;repo=2/);
  assert.match(draft.text, /Execution duration: 60000 ms/);
  for (const body of [draft.text, draft.html]) {
    for (const part of ["Morning briefing", "Team Binary Bandits", "View Full Report", "1 succeeded · 0 failed",
      `https://github.com/team/project/commit/${base.run.baseCommit}`, "Verified repair candidates", "Recovery evidence", "Recommended next steps"]) {
      assert.ok(body.includes(part), part);
    }
  }
});

test("omit missing, unsafe and credential-bearing links; unknown timing and branch stay unknown", async () => {
  const input = await report(checkpoint({ createdAt: "2025-01-01T00:00:00.000Z" }));
  for (const url of [undefined, "", "bad", "http://unsafe.invalid", "javascript:alert(1)", "https://user:pw@host.invalid/", "https://a.invalid/?token=private"]) {
    const draft = composeDigest(input, url);
    assert.doesNotMatch(draft.html + draft.text, /View Full Report|github.com|private|<a /);
    assert.match(draft.text, /Elapsed to checkpoint: Unknown/);
    assert.match(draft.text, /Branch: Not recorded/);
  }
});

test("report failed workflow without counting unattempted work, exposing secrets or claiming verification", async () => {
  const failed = { ...task, status: "failed" as const, objective: "password=private-marker", error: problem };
  const input = await report(checkpoint({ tasks: [failed], phase: "failed", repairs: [], verifications: [] }));
  const { html, text } = composeDigest(input);
  assert.doesNotMatch(html + text, /private-marker/);
  for (const fact of ["Workflow checkpoint: failed", "Failed tasks: 1", "Tasks attempted (recorded results): 0",
    "Unresolved issues (including unplanned): 1", "Verification attempts: 0", "Verification outcomes: None recorded", "Verified repair candidates: 0", "TIMEOUT"]) {
    assert.ok(text.includes(fact), fact);
  }
});

function assertVerification({ html, text }: ReturnType<typeof composeDigest>, count: number, outcomes: string) {
  const rows = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.ok(rows.includes(`Verification attempts ${count} Verification outcomes ${outcomes}`));
  assert.ok(text.includes(`Verification attempts: ${count}\nVerification outcomes: ${outcomes}`));
  for (const body of [html, text]) {
    assert.match(body, new RegExp(`Repair attempts: \\d+ · Verification attempts: ${count}\\b`));
    assert.equal(body.includes("Conflicting evidence"), outcomes.startsWith("Conflicting evidence"));
  }
}

test("fixture: an unrelated final repair failure does not hide the recovered candidate's verification", async () => {
  const draft = composeDigest(await report(await offlineCheckpoint()));
  assertVerification(draft, 1, "1 succeeded · 0 failed");
  for (const fact of ["Total findings recorded: 2", "Tasks attempted (recorded results): 2", "Repair attempts: 3",
    "Verified repair candidates: 1", "Unresolved tasks: 1", "Unresolved issues (including unplanned): 1",
    "Failed tasks: 1", "Task retries: 1", "Recovered tasks: 1", "2 recorded errors", "WORKSPACE_BUSY", "NO_MATCH"]) {
    assert.ok(draft.text.includes(fact), fact);
  }
  assert.doesNotMatch(draft.text + draft.html, /\b(applied|committed)\b/i);
});

test("identical verification replays count once; a failed outcome and matching event are not a conflict", async () => {
  const failed = { ...verification, outcome: { status: "failed" as const, error: problem } };
  const step = { agent: "quality-verifier" as const, taskId: task.taskId, retryCount: 0 };
  const events = [{ ...event(1, "failed", problem), step }];
  const input = checkpoint({ tasks: [{ ...task, status: "failed", error: problem }], phase: "failed",
    events, verifications: [failed, failed] });
  assertVerification(composeDigest(await report(input)), 1, "0 succeeded · 1 failed");
  const retried = checkpoint({ tasks: [{ ...task, retryCount: 1 }], events,
    repairs: [repair, { ...repair, retryCount: 1 }], verifications: [failed, failed, { ...verification, retryCount: 1 }] });
  const draft = composeDigest(await report(retried));
  assertVerification(draft, 2, "1 succeeded · 1 failed");
  assert.match(draft.text, /Recovered tasks: 1/);
  assert.match(draft.text, /Verified repair candidates: 1/);
});

test("contradictory verification evidence preserves the attempt count but withholds outcomes", async () => {
  const step = { agent: "quality-verifier" as const, taskId: task.taskId, retryCount: 0 };
  const other = { ...verification, patchRef: "different" };
  for (const input of [checkpoint({ verifications: [verification, other] }), checkpoint({ verifications: [other] }),
    checkpoint({ events: [{ ...event(1, "failed", problem), step }] }),
    checkpoint({ verifications: [{ ...verification, retryCount: 1 }] }),
    checkpoint({ verifications: [{ ...verification, checks: [{ name: "identity", status: "failed" }] }] })]) {
    const draft = composeDigest(await report(input));
    assertVerification(draft, 1, "Conflicting evidence — review required");
    assert.doesNotMatch(draft.text + draft.html, /\d+ succeeded · \d+ failed/);
    assert.match(draft.text, /Verified repair candidates: 0/);
  }
});

test("missing verification and zero-attempt partial runs never infer verification from a task or finding", async () => {
  const missing = composeDigest(await report(checkpoint({ verifications: [] })));
  assertVerification(missing, 0, "None recorded");
  assert.match(missing.text, /EVIDENCE_MISMATCH/);
  assert.match(missing.text, /Verified repair candidates: 0/);
  const partial = composeDigest(await report(checkpoint({ phase: "waiting", tasks: [], repairs: [], verifications: [] })));
  assertVerification(partial, 0, "None recorded");
  assert.match(partial.text, /Tasks attempted \(recorded results\): 0/);
  assert.match(partial.text, /Unresolved tasks: 0\nUnresolved issues \(including unplanned\): 1/);
});

test("partial report separates a verified candidate from an excluded finding", async () => {
  const input = await report(checkpoint({ phase: "waiting", issues: [task.issue, issue(2)] }));
  const draft = composeDigest(input);
  assertVerification(draft, 1, "1 succeeded · 0 failed");
  for (const body of [draft.text, draft.html]) {
    assert.match(body, /Recorded findings: 2 · Without tasks: 1 · Tasks: 1/);
    assert.match(body, /Partial checkpoint: 1 verified repairs, 0 unresolved tasks, 0 recorded errors/);
  }
  assert.match(draft.text, /Unresolved issues \(including unplanned\): 1/);
  input.channels.dashboard.metrics.verificationAttempts = 2;
  assert.throws(() => composeDigest(input), /Report and checkpoint do not match/);
});

test("mixed checkpoints, injected draft HTML and negative execution durations cannot be sent", async () => {
  const input = await report();
  assert.throws(() => composeDigest({ ...input, completedAt: "2025-01-01T00:00:00.000Z" }));
  assert.throws(() => composeDigest({ ...input, checkpoint: { ...input.checkpoint, id: "other" } }));
  assert.throws(() => composeDigest({ ...input, channels: { ...input.channels, email: { ...input.channels.email, html: "<script>" } } }));
});
