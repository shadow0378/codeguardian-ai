import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { checkpoint } from "../../../agents/morning-report/tests/fixtures.js";
import { createDelivery } from "../delivery.js";
import { claim, readDeliveryStatus } from "../records.js";
import { report, setup } from "./fixtures.js";

test("new process sees accepted and interrupted claims, including path-like IDs, without resending", async t => {
  const { root, dependencies, counts } = await setup(t);
  const runId = "../run:42";
  await promisify(execFile)(process.execPath, ["--import", "tsx", join(import.meta.dirname, "claim-worker.ts"), root, runId]);
  assert.equal((await readdir(root)).length, 2);
  assert.equal((await readDeliveryStatus(runId, "test", root)).status, "not_found");
  assert.equal((await readDeliveryStatus(runId, "digest", root)).status, "accepted");
  for (const [workflowRunId, status] of [[runId, "duplicate"], ["interrupted", "uncertain"]]) {
    const input = await report(checkpoint({ run: { ...checkpoint().run, workflowRunId } }));
    assert.equal((await createDelivery(dependencies)(input)).status, status);
  }
  assert.equal(counts.connect, 0);
});

test("corrupt state and unwritable record directory fail closed before contacting SMTP", async t => {
  const { root, dependencies, counts } = await setup(t);
  const input = await report();
  const runId = input.checkpoint.run.workflowRunId;
  const owner = await claim(root, "digest", runId);
  owner!.finish();
  const file = join(root, (await readdir(root))[0]);
  await writeFile(file, "{");
  assert.equal((await createDelivery(dependencies)(input)).status, "uncertain");
  assert.equal((await createDelivery({ ...dependencies, root: file })(input)).code, "STORAGE_UNAVAILABLE");
  assert.equal(counts.connect, 0);
});
