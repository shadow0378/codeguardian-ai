import assert from "node:assert/strict";
import { link, mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { renderEmail } from "../../../agents/morning-report/email.js";
import test, { type TestContext } from "node:test";
import { publish, scanning } from "../../../server/tests/fixtures.js";
import { startWorkflow } from "../../../workflow/index.js";
import { demoTarget } from "../../../workflow/offline.js";
import { fixture } from "../../../workflow/tests/fixtures.js";
import { runCommand } from "../cli.js";
import { claim } from "../records.js";
import { setup } from "./fixtures.js";

async function host(t: TestContext) {
  const workflow = await fixture(t);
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
