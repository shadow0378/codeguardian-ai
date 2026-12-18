import assert from "node:assert/strict";
import test from "node:test";
import { checkpoint, problem, task } from "../../../agents/morning-report/tests/fixtures.js";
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
    "Unresolved issues (including unplanned): 1", "Verification attempts: None recorded", "Verified repair candidates: 0", "TIMEOUT"]) {
    assert.ok(text.includes(fact), fact);
  }
});

test("mixed checkpoints, injected draft HTML and negative execution durations cannot be sent", async () => {
  const input = await report();
  assert.throws(() => composeDigest({ ...input, completedAt: "2025-01-01T00:00:00.000Z" }));
  assert.throws(() => composeDigest({ ...input, checkpoint: { ...input.checkpoint, id: "other" } }));
  assert.throws(() => composeDigest({ ...input, channels: { ...input.channels, email: { ...input.channels.email, html: "<script>" } } }));
});
