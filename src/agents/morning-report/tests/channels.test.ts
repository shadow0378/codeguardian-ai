import assert from "node:assert/strict";
import test from "node:test";
import { createMorningReportGenerator } from "../index.js";
import { channels, checkpoint, event, now, problem, task } from "./fixtures.js";

test("dashboard and responsive HTML and text drafts agree on evidence, failures and recommendations", async () => {
  const input = checkpoint({ phase: "failed", tasks: [{ ...task, status: "failed", error: problem }],
    repairs: [], verifications: [], events: [event(1, "failed")] });
  const { dashboard, output, email } = await channels(input);
  assert.deepEqual(output, dashboard.report);
  assert.deepEqual(JSON.parse(JSON.stringify(dashboard)), dashboard);
  assert.match(email.html, /@media only screen/);
  assert.match(email.html, /width=device-width/);
  assert.doesNotMatch(email.html, /<script|<form|<img|https?:\/\//i);
  assert.match(email.subject, /0 verified, 1 unresolved/);
  for (const body of [email.text, email.html]) {
    for (const value of [output.summary, output.generatedAt, task.issue.filePath, "TIMEOUT", "repository-scanner", ...output.nextSteps]) {
      assert.ok(body.includes(value), value);
    }
    assert.doesNotMatch(body, /Private log text/);
  }
});

test("escape markup, remove sensitive fields and omit raw event logs across both channels", async () => {
  const unsafe = { ...task, status: "waiting" as const, objective: '<script>alert("bad")</script> & review',
    issue: { ...task.issue, description: "token=private-marker" } };
  const { dashboard, email, output } = await channels(checkpoint({ tasks: [unsafe], repairs: [], verifications: [],
    events: [event(1, "failed", { ...problem, message: "Bearer private-marker" })] }));
  assert.doesNotMatch(JSON.stringify({ dashboard, email, output }), /private-marker|Private log text/);
  assert.doesNotMatch(email.html, /<script>/);
  assert.match(email.html, /&lt;script&gt;alert\(&quot;bad&quot;\)&lt;\/script&gt; &amp; review/);
  assert.match(email.text, /<script>/);
});

test("reject header injection or credentials in run identity instead of rewriting provenance", async () => {
  const input = checkpoint();
  for (const repository of ["repo\r\nBcc: nobody", "https://user:secret@example.org/repo"]) {
    await assert.rejects(channels({ ...input, run: { ...input.run, repository } }), /Unsafe report identity/);
  }
});

test("observer mutations cannot change the returned contract and failures are sanitized", async () => {
  const generate = createMorningReportGenerator({ now, onReport({ dashboard }) {
    Object.assign(dashboard.report, { summary: "altered" });
  } });
  assert.notEqual((await generate(checkpoint())).summary, "altered");
  const statuses: string[] = [];
  const broken = createMorningReportGenerator({ onEvent: e => statuses.push(e.status), onReport() { throw new Error("private"); } });
  await assert.rejects(broken(checkpoint()), { message: "Morning report generation did not complete." });
  assert.deepEqual(statuses, ["running", "failed"]);
});
