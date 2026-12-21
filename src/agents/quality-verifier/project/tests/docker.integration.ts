import assert from "node:assert/strict";
import test from "node:test";
import { verificationContext } from "../../../../../scripts/prepare-verification.js";
import { verifyDockerProject } from "../docker.js";
import { dockerFixture } from "./docker-fixture.js";

// Deliberately outside src/**/*.test.ts. Explicit invocation is an assertion
// that the reviewed local image exists; missing Docker or a bad ID must fail.
test("Docker integration: compile and test two independently authorized synthetic trees", async t => {
  const imageId = process.env.CODEGUARDIAN_VERIFICATION_IMAGE;
  assert.ok(imageId && /^sha256:[a-f0-9]{64}$/.test(imageId), "Set the reviewed local verification image ID.");
  const { host, input } = await dockerFixture(t, { imageId, ...await verificationContext() });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  t.after(() => { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); });
  const result = await verifyDockerProject(host, input, AbortSignal.any([controller.signal, t.signal]));
  t.diagnostic(`verification ${JSON.stringify({ outcome: result.outcome, reason: "reason" in result ? result.reason : undefined,
    containers: result.containers, phases: [result.baseline, result.candidate].map(row => row &&
      { compilation: row.compilation.exitCode, regression: row.regression.exitCode, counts: row.counts }) })}`);
  assert.equal(result.kind, "docker-project-comparison/v1");
  assert.equal(result.verified, true, JSON.stringify(result));
  assert.equal(result.outcome, "verified");
  assert.equal(result.imageId, imageId);
  assert.equal(result.containers.length, 2);
  assert.ok(result.containers.every(row => row.creation === "acknowledged" && /^[a-f0-9]{64}$/.test(row.containerId ?? "")));
  assert.notEqual(result.containers[0].containerId, result.containers[1].containerId);
  assert.ok(result.containers.every(row => row.removed && row.imageId === imageId && row.exitCode === 0));
  for (const phase of [result.baseline, result.candidate]) {
    assert.equal(phase?.compilation.exitCode, 0);
    assert.equal(phase.regression.exitCode, 0);
    assert.deepEqual(phase.counts, { total: 2, passed: 2, failed: 0, skipped: 0 });
  }
});
