import assert from "node:assert/strict";
import { link, mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { renderEmail } from "../../../agents/morning-report/email.js";
import test, { type TestContext } from "node:test";
import { api, publish, scanning } from "../../../server/tests/fixtures.js";
import { dispatchDigest } from "../../../workflow/email.js";
import { startWorkflow } from "../../../workflow/index.js";
import { demoFinding, demoTarget } from "../../../workflow/offline.js";
import { fixture } from "../../../workflow/tests/fixtures.js";
import { runCommand } from "../cli.js";
import { claim } from "../records.js";
import { setup } from "./fixtures.js";

async function host(t: TestContext, rows?: unknown[]) {
  const workflow = await fixture(t, rows);
  const mail = await setup(t);
  const preview = (id: string) => runCommand(["preview", "--run-id", id], { ...mail.dependencies, runsRoot: workflow.root });
  return { ...workflow, mail, preview };
}

async function snapshot(dir: string) {
  const names = await readdir(dir, { recursive: true, withFileTypes: true });
  const paths = names.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  return Promise.all(paths.map(async path => [path, await readFile(path)] as const));
}

test("preview uses saved evidence in both formats without changing history, claims or SMTP", async t => {
  const { options, root, read, mail, preview } = await host(t);
  await startWorkflow(demoTarget, options, "saved");
  const state = await read("saved");
  const { dashboard, email } = state.channels!;
  const owner = await claim(mail.root, "digest", "saved");
  await owner!.save({ status: "uncertain", attempts: 1 });
  owner!.finish();
  const before = await snapshot(root);
  const [[record, bytes]] = await snapshot(mail.root);
  const result = await preview("saved");
  if (!("path" in result) || !result.path || !result.textPath) assert.fail(JSON.stringify(result));
  assert.equal(result.status, "preview");
  assert.equal(result.path, join(mail.root, "preview-saved.html"));
  assert.equal(result.textPath, join(mail.root, "preview-saved.txt"));
  const html = await readFile(result.path, "utf8");
  const text = await readFile(result.textPath, "utf8");
  for (const body of [html, text]) {
    for (const value of ["saved offline / synthetic workflow", "Run: saved", dashboard.report.generatedAt,
      dashboard.report.summary, state.branch, `Recorded findings: ${dashboard.metrics.findings}`,
      `Verification attempts: ${dashboard.metrics.verificationAttempts}`]) assert.ok(body.includes(value), value);
    assert.doesNotMatch(body, /offline-preview|smtp\.test\.invalid/);
  }
  assert.ok(text.includes(email.text));
  assert.equal((await preview("saved")).status, "preview");
  assert.deepEqual(await snapshot(root), before);
  assert.deepEqual(await readFile(record), bytes);
  assert.deepEqual((await readdir(mail.root)).sort(), [basename(record), "preview-saved.html", "preview-saved.txt"]);
  assert.equal(mail.counts.connect, 0);
  assert.equal(mail.sent.length, 0);
});

test("missing or unsafe workflow IDs, unpublished reports and malformed checkpoints never fall back to fixtures", async t => {
  const { root, preview, mail } = await host(t);
  await mkdir(join(root, "nonfile", "checkpoint.json"), { recursive: true });
  assert.equal((await preview("nonfile")).status, "invalid");
  const file = await publish(root, scanning("incomplete"));
  for (const id of ["missing", "incomplete", "", "..", "../incomplete", "..\\incomplete", "con", "C:\\runs", "a".repeat(81)]) {
    assert.equal((await preview(id)).status, "invalid");
  }
  for (const raw of ["{", "", JSON.stringify({ state: scanning("incomplete"), digest: "wrong" })]) {
    await writeFile(file, raw);
    assert.equal((await preview("incomplete")).status, "invalid");
  }
  assert.deepEqual(await readdir(mail.root), []);
  assert.equal(mail.counts.connect, 0);
});

test("even checksummed mismatched identities, altered metrics or unsafe drafts fail closed", async t => {
  const { root, options, read, preview, mail } = await host(t);
  await startWorkflow(demoTarget, options, "original");
  const original = await read("original");
  await publish(root, original, "other");
  assert.equal((await preview("other")).status, "invalid");
  for (const change of ["workflow", "branch", "report", "metrics", "checkpoint", "draft", "missing", "summary"]) {
    const state = structuredClone(original);
    const { dashboard, email } = state.channels!;
    if (change === "workflow") Object.assign(state.checkpoint.run, { workflowId: "other" });
    if (change === "branch") state.branch = "../private";
    if (change === "report") Object.assign(dashboard.report.run, { workflowRunId: "other" });
    if (change === "metrics") dashboard.metrics.verified++;
    if (change === "checkpoint") dashboard.checkpoint.id = "other";
    if (change === "draft") Object.assign(email, { html: "<script>private</script>" });
    if (change === "missing") delete state.channels;
    if (change === "summary") {
      Object.assign(dashboard.report, { summary: "private" });
      state.channels = { dashboard, email: renderEmail(dashboard) };
    }
    await publish(root, state);
    const result = await preview("original");
    assert.equal(result.status, "invalid", change);
    assert.ok(!JSON.stringify(result).includes("private"));
  }
  assert.deepEqual(await readdir(mail.root), []);
  assert.equal(mail.counts.connect, 0);
});

// Build an isolated publication with real agent outputs and a simulated live-mode envelope.
// Never run a live scan, use the operator's runs, or create a network SMTP client.
async function finalized(t: TestContext, rows?: unknown[]) {
  const context = await host(t, rows);
  const { root, options, read, preview, mail } = context;
  const id = "final";
  await startWorkflow(demoTarget, options, id);
  const state = { ...await read(id), mode: "live" as const };
  const file = await publish(root, state);
  const approvedRecipient = mail.env.EMAIL_TO;
  const dependencies = { ...mail.dependencies, runsRoot: root, approvedRecipient };
  async function review() {
    const result = await preview(id);
    if (!("previewId" in result) || typeof result.previewId !== "string") assert.fail("Missing preview ID");
    return result.previewId;
  }
  const confirmation = await review();
  const send = (key = confirmation, run = id) => runCommand(["send-report", "--run-id", run, "--confirm-send", key], dependencies);
  const workflowSend = () => dispatchDigest({ dependencies: mail.dependencies, approve: () => true },
    { checkpoint: state.checkpoint, channels: state.channels!, branch: state.branch }, `${id}:morning`, new AbortController().signal);
  return { ...context, state, id, file, dependencies, review, send, workflowSend };
}

test("confirmed saved report preserves history, preview content, digest identity and API status", async t => {
  const { root, mail, send, id, workflowSend } = await finalized(t);
  const before = await snapshot(root);
  const { get } = await api(t, root, mail.root);
  mail.env.DASHBOARD_URL = "https://changed.example.invalid/report";
  const results = await Promise.all([send(), send()]);
  assert.equal(results.filter(result => result.status === "accepted").length, 1);
  assert.equal((await send()).status, "duplicate");
  assert.equal(await workflowSend(), "sent");
  assert.equal(mail.counts.connect, 1);
  assert.equal(mail.sent.length, 1);
  const draft = mail.sent[0];
  assert.match(draft.text, /Run: final/);
  assert.doesNotMatch(draft.text + draft.html, /changed\.example|Preview only|Offline fixture/);
  for (const format of ["html", "txt"]) {
    const preview = await readFile(join(mail.root, `preview-${id}.${format}`), "utf8");
    const label = "Preview only: saved live workflow";
    if (format === "html") assert.equal(preview.replace(`<p><strong>${label}</strong></p>`, ""), draft.html);
    else assert.equal(preview, `${label}\n\n${draft.text}`);
  }
  const receipt = await get<"email-status">(`/api/runs/${id}/email-status`);
  assert.equal(receipt.workflowRunId, id);
  assert.equal(receipt.delivery, "disabled");
  assert.equal(receipt.digest.status, "accepted");
  assert.equal(receipt.digest.attempts, 1);
  assert.deepEqual(await snapshot(root), before);
  for (const value of [mail.env.SMTP_PASSWORD, mail.env.SMTP_USER, mail.env.EMAIL_TO]) {
    assert.ok(!JSON.stringify([receipt, results]).includes(value!));
  }
});

test("a workflow digest claim blocks standalone delivery in the reverse order", async t => {
  const { mail, workflowSend, send } = await finalized(t);
  assert.equal(await workflowSend(), "sent");
  assert.equal((await send()).status, "duplicate");
  assert.equal(mail.sent.length, 1);
});

test("partial publication separates excluded findings from verified candidates", async t => {
  const unsupported = { ...demoFinding, key: "other", rule: "typescript:S7773", message: "Prefer Number.parseInt." };
  const { state, mail, send } = await finalized(t, [demoFinding, unsupported]);
  assert.equal(state.status, "partial");
  assert.equal((await send()).status, "accepted");
  const draft = mail.sent[0];
  assert.match(draft.subject, /^\[partial\].*1 verified, 0 unresolved tasks · Excluded findings without a task: 1/);
  assert.match(draft.text, /Excluded findings without a task \(not repairs\): 1/);
  assert.match(draft.text, /Verified repair candidates: 1/);
  assert.match(draft.text, /Unresolved issues \(including unplanned\): 1/);
  assert.match(draft.html, /Excluded findings without a task \(not repairs\)/);
  assert.match(draft.html, /Recorded findings: 2 · Without tasks: 1 · Tasks: 1/);
});

test("a finalized partial run with only exclusions reports no repairs, not a clean scan", async t => {
  const { mail, send } = await finalized(t, [{ ...demoFinding, rule: "typescript:S7773", message: "Prefer Number.parseInt." }]);
  assert.equal((await send()).status, "accepted");
  const { text, subject } = mail.sent[0];
  assert.match(subject, /^\[partial\].*0 verified, 0 unresolved tasks · Excluded findings without a task: 1/);
  assert.match(text, /Total findings recorded: 1/);
  assert.match(text, /Tasks attempted \(recorded results\): 0/);
  assert.match(text, /Verification attempts: 0/);
  assert.match(text, /Unresolved issues \(including unplanned\): 1/);
});

test("disabled, unconfirmed, stale or unauthorized approval cannot open SMTP or claim a run", async t => {
  const { dependencies, id, mail, send, root, state } = await finalized(t, []);
  const before = await snapshot(mail.root);
  const args = ["send-report", "--run-id", id];
  assert.equal((await runCommand(args, dependencies)).status, "not_authorized");
  mail.env.EMAIL_ENABLED = "false";
  assert.equal((await send()).status, "disabled");
  mail.env.EMAIL_ENABLED = "true";
  assert.equal((await send("0".repeat(64))).status, "not_authorized");
  const approved = mail.env.EMAIL_TO;
  for (const address of ["another@test.invalid", `${approved},another@test.invalid`]) {
    mail.env.EMAIL_TO = address;
    assert.equal((await send()).status, "not_authorized");
  }
  mail.env.EMAIL_TO = approved;
  dependencies.approvedRecipient = undefined;
  assert.equal((await send()).status, "not_authorized");
  dependencies.approvedRecipient = approved;
  await publish(root, { ...state, branch: "other" });
  assert.equal((await send()).status, "not_authorized");
  assert.equal(mail.counts.connect, 0);
  assert.deepEqual(await snapshot(mail.root), before);
});

test("invalid IDs, missing, corrupt and unfinished or offline reports never reach SMTP", async t => {
  const { file, root, id, state, mail, send, review } = await finalized(t, []);
  for (const run of ["../final", "", "CON", "missing"]) assert.equal((await send(undefined, run)).status, "invalid");
  for (const raw of ["{", JSON.stringify({ state, digest: "wrong" })]) {
    await writeFile(file, raw);
    assert.equal((await send()).status, "invalid");
  }
  await publish(root, scanning(id));
  assert.equal((await send()).status, "invalid");
  for (const invalid of [{ mode: "offline" as const }, { endedAt: undefined }, { endedAt: "2000-01-01T00:00:00.000Z" },
    { logs: [] }, { status: "partial" as const }]) {
    await publish(root, { ...state, ...invalid });
    assert.equal((await send(await review())).status, "invalid");
  }
  const altered = structuredClone(state);
  altered.channels!.dashboard.metrics.findings++;
  await publish(root, altered);
  assert.equal((await send()).status, "invalid");
  for (const delivery of ["sent", "pending", "sending", "failed", "uncertain"] as const) {
    await publish(root, { ...state, delivery });
    assert.equal((await send(await review())).status, "not_authorized");
  }
  assert.equal(mail.counts.connect, 0);
  assert.deepEqual((await readdir(mail.root)).sort(), ["preview-final.html", "preview-final.txt"]);
});

test("unknown SMTP acceptance remains uncertain on both paths with no retries or private diagnostics", async t => {
  const { mail, send, workflowSend, id } = await finalized(t, []);
  mail.transport.send = async () => {
    throw Object.assign(new Error(mail.env.SMTP_PASSWORD), { code: "ECONNRESET", command: "DATA" });
  };
  for (const result of [await send(), await send(), await runCommand(["status", "--run-id", id], mail.dependencies)]) {
    assert.equal(result.status, "uncertain");
    assert.ok(!JSON.stringify(result).includes(mail.env.SMTP_PASSWORD!));
  }
  assert.equal(await workflowSend(), "uncertain");
  assert.equal(mail.counts.connect, 1);
  assert.deepEqual(mail.delays, []);
});

for (const kind of ["checkpoint hard link", "run directory link"]) {
  test(`preview rejects a ${kind}`, async t => {
    const { root, options, preview, mail } = await host(t);
    await startWorkflow(demoTarget, options, "linked");
    const dir = join(root, "linked");
    const copy = join(root, "copy");
    try {
      if (kind === "checkpoint hard link") await link(join(dir, "checkpoint.json"), copy);
      else {
        await rename(dir, copy);
        await symlink(copy, dir, process.platform === "win32" ? "junction" : "dir");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip(`Host denied ${kind} creation`);
      throw error;
    }
    assert.equal((await preview("linked")).status, "invalid");
    assert.deepEqual(await readdir(mail.root), []);
  });
}
