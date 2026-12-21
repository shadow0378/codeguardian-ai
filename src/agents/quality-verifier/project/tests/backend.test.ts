import assert from "node:assert/strict";
import { appendFile, link, readFile } from "node:fs/promises";
import test from "node:test";
import { checkPath, sha256 } from "../../../code-repair/workspace.js";
import { validateSourceBinding } from "../../shared/binding.js";
import { validateSourceManifest } from "../../shared/manifest.js";
import { reconstructBackend, type BackendHost } from "../backend.js";
import { backendSources, backendTests, definitions, dependencies, repairTarget } from "../backend-inventory.js";
import { backendLimits, prepareBackend, type BackendReview } from "../backend-profile.js";
import { prepareComparison } from "../policy.js";
import { backendFixture, edited, peer, reviewFor, sources } from "./backend-fixture.js";
import { fixture } from "./fixtures.js";

const rejected = { code: "INVALID_BACKEND_INPUT" };

test("the reviewed backend fixes compilation, regression files, case IDs and support inputs separately from shared source", () => {
  const review = reviewFor("a".repeat(40));
  const plan = prepareBackend(review);
  assert.deepEqual(plan.compilation, ["tsc", "--noEmit"]);
  assert.deepEqual(plan.regression, ["node", "--import", "tsx", "--test", "--test-concurrency=2", ...backendTests]);
  assert.ok(backendSources.includes(repairTarget));
  backendSources.forEach(checkPath);
  assert.throws(() => checkPath("src/workflow/authorization.ts"));
  const pins = plan.inputs.map(file => file.path);
  assert.deepEqual(pins, [...dependencies, ...definitions].sort());
  for (const path of ["quickstart.ts", "skills.ts", "tools.ts", "scripts/check-scaffold.ts", "scripts/prepare-verification.ts",
    "src/workflow/authorization.ts", "src/server/routes.ts", "src/integrations/sonarqube/client.ts", "src/workflow/tests/crash-worker.ts",
    "src/integrations/email/tests/claim-worker.ts", "docker/verification/number.test.ts", "docker/verification/runner.mjs",
    "omega.agent.json", "tsconfig.json", ...dependencies, ...backendTests]) {
    assert.ok(pins.includes(path), path);
    assert.ok(!backendSources.includes(path), path);
  }
  assert.deepEqual(pins.filter(path => path.startsWith("src/") && path.endsWith(".test.ts")), backendTests);
  assert.ok(![...pins, ...backendSources].some(path => /^(?:frontend|node_modules|\.)/.test(path)));
  assert.ok(!plan.regression.includes("src/agents/quality-verifier/project/tests/docker.integration.ts"));
  assert.ok([plan, plan.inputs, plan.inventory, plan.regression, ...plan.inputs].every(Object.isFrozen));
});

test("a changed harness, dependency, case inventory or budget requires a new review, but no fabricated environment", () => {
  const review = reviewFor("a".repeat(40));
  const plan = prepareBackend(review);
  const updated = (path: string) => review.trusted.map(pin => pin.path === path ? { ...pin, digest: sha256("new") } : pin);
  const cases = review.cases.map((row, i) => i ? row : { ...row, ids: [...row.ids, sha256("additional nested case")] });
  for (const change of [{ harnessDigest: sha256("new harness") }, { timeoutMs: 500 }, { cases },
    ...[...dependencies, "tsconfig.json", backendTests[0]].map(path => ({ trusted: updated(path) }))]) {
    const next = prepareBackend({ ...review, ...change });
    assert.notEqual(next.suiteHash, plan.suiteHash);
    assert.notEqual(next.policyDigest, plan.policyDigest);
    assert.equal(next.expected.digest, plan.expected.digest);
  }
  assert.equal("environmentDigest" in plan, false);
  const { target, policy } = fixture();
  const { dependencyDigest, definitionsDigest, timeoutMs, inventory: testIds } = plan;
  const comparison = prepareComparison(target, { ...policy, dependencyDigest, definitionsDigest, timeoutMs, testIds });
  assert.equal(comparison.binding.policyDigest, plan.policyDigest);
});

test("refuse path substitutions, missing or duplicate tests, unsafe inputs and resource overruns before a read", () => {
  const review = reviewFor("a".repeat(40));
  const { cases, trusted, baseline } = review;
  const [first, ...rest] = trusted;
  const refuse = (change: Partial<BackendReview>) => assert.throws(() => prepareBackend({ ...review, ...change }));
  for (const path of [rest[0].path, first.path.toUpperCase(), "../a.ts", ".env", "src/auth.ts", "src/a.js", "frontend/app.ts"]) {
    refuse({ trusted: [{ ...first, path }, ...rest] });
    refuse({ baseline: { ...baseline, files: [{ ...baseline.files[0], path }, ...baseline.files.slice(1)] } });
  }
  refuse({ trusted: rest });
  refuse({ trusted: [...trusted, first] });
  refuse({ trusted: [{ ...first, size: backendLimits.fileBytes + 1 }, ...rest] });
  refuse({ trusted: trusted.map(pin => ({ ...pin, size: backendLimits.fileBytes })) });
  refuse({ cases: cases.slice(1) });
  refuse({ cases: [cases[1], ...cases.slice(1)] });
  refuse({ cases: [{ ...cases[0], ids: [] }, ...cases.slice(1)] });
  refuse({ cases: [{ ...cases[0], ids: cases[1].ids }, ...cases.slice(1)] });
  refuse({ repository: "another/repo" });
  refuse({ baseCommit: "main" });
  refuse({ timeoutMs: 60_001 });
  refuse({ ...review, command: "untrusted" } as BackendReview);
});

for (const algorithm of ["sha1", "sha256"] as const) {
  test(`fresh ${algorithm} approval reconstructs exactly one edit and yields no execution or Sonar verdict`, async t => {
    const { host, input, git } = await backendFixture(t, { algorithm, retry: algorithm === "sha1" ? 0 : 1 });
    assert.match(git.commit.id, algorithm === "sha1" ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/);
    const blob = git.blobs.get(repairTarget)!;
    const stored = await readFile(blob);
    const controller = new AbortController();
    const result = await reconstructBackend(host, input, controller.signal);
    const { binding, baseline, candidate, plan } = result;
    const { run, task, change } = input;
    const attempt = { repository: run.repository, baseCommit: run.baseCommit, workflowRunId: run.workflowRunId,
      taskId: task.taskId, retryCount: task.retryCount, patchRef: change.patchRef, filePath: repairTarget, policyDigest: plan.policyDigest };
    assert.equal(result.kind, "offline-backend-pair/v1");
    assert.equal(result.verified, false);
    assert.equal(result.requireSonar, true);
    assert.equal(result.revisionBinding, host.artifact.bindingHash);
    assert.ok(!("outcome" in result || "checks" in result || "imageId" in result));
    assert.doesNotMatch(JSON.stringify(result), /parseInt\(|guardian-backend-|approved|expiresAt/);
    assert.deepEqual(validateSourceManifest(backendSources, sources(), baseline), host.review.baseline);
    assert.deepEqual(validateSourceManifest(backendSources, sources(edited), candidate), candidate);
    assert.deepEqual(validateSourceBinding(attempt, backendSources, sources(), sources(edited), binding), binding);
    assert.notEqual(baseline.digest, candidate.digest);
    assert.equal(baseline.inventoryDigest, candidate.inventoryDigest);
    assert.deepEqual(baseline.files.filter((file, i) => file.digest !== candidate.files[i].digest).map(file => file.path), [repairTarget]);
    assert.deepEqual(await readFile(blob), stored);
    assert.ok([result, binding, baseline, candidate, baseline.files, ...baseline.files].every(Object.isFrozen));
    const copy = result.sources("baseline");
    copy.find(file => file.path === peer)!.bytes.fill(0);
    copy.pop();
    assert.deepEqual(validateSourceManifest(backendSources, result.sources("baseline"), baseline), baseline);
    assert.deepEqual(validateSourceManifest(backendSources, result.sources("candidate"), candidate), candidate);
    assert.throws(() => validateSourceBinding({ ...attempt, retryCount: task.retryCount + 1 }, backendSources, sources(), sources(edited), binding));
    assert.throws(() => validateSourceBinding(attempt, backendSources, sources(), sources(edited + "\n"), binding));
    controller.abort();
    assert.throws(() => result.sources("baseline"), rejected);
  });
}

test("neither a change nor a prior approval substitutes for the matching scanner, artifact and fresh verify grant", async t => {
  const { host, input, patch } = await backendFixture(t);
  const { revision, artifact, review } = host;
  const refuse = (overrides: Partial<BackendHost>, request = input) =>
    assert.rejects(reconstructBackend({ ...host, ...overrides }, request), rejected);
  await refuse({ revision: { ...revision, async approve() { return undefined; } } });
  await refuse({ revision: { ...revision, async approve(request, signal) {
    const decision = await revision.approve(request, signal);
    return decision && { ...decision, expiresAt: Date.now() - 1 };
  } } });
  await refuse({ revision: { ...revision, repository: "wrong/repo" } });
  await refuse({ review: { ...review, harnessDigest: sha256("alternate") } });
  await refuse({ runRoot: process.cwd() });
  await refuse({ scanHash: sha256("different scan") });
  await refuse({ branch: "alternate" });
  for (const change of [{ bindingHash: undefined }, { bindingHash: sha256("other") }, { taskId: "other" },
    { retryCount: 1 }, { filePath: peer }, { baseHash: sha256("other") }, { patchRef: "preview" }, { requireSonar: false }]) {
    await refuse({ artifact: { ...artifact, ...change } });
  }
  await refuse({}, { ...input, run: { ...input.run, repository: "different/repo" } });
  await refuse({}, { ...input, run: { ...input.run, baseCommit: "f".repeat(input.run.baseCommit.length) } });
  await refuse({}, { ...input, run: { ...input.run, workflowRunId: "other-run" } });
  await refuse({}, { ...input, task: { ...input.task, retryCount: 1 } });
  await refuse({}, { ...input, task: { ...input.task, issue: { ...input.task.issue, filePath: backendTests[0] } } });
  await refuse({}, { ...input, change: { ...input.change, changedFiles: [repairTarget, peer] } });
  await refuse({ resolvePatch: () => undefined });
  await refuse({ resolvePatch: () => patch.replace("digits[4]", "digits[3]") });
  await refuse({ resolvePatch: () => { throw new Error("private resolver output"); } });
  await refuse({ ...host, execute: () => assert.fail() } as BackendHost);
  await assert.rejects(reconstructBackend(host, input, AbortSignal.abort()), rejected);
  const cancellation = new AbortController();
  await assert.rejects(reconstructBackend({ ...host, resolvePatch() {
    cancellation.abort();
    return patch;
  } }, input, cancellation.signal), rejected);
});

for (const path of [peer, backendTests[0], "tsconfig.json", ...dependencies, "docker/verification/runner.mjs", "src/workflow/store.ts"]) {
  test(`a valid commit is insufficient when reviewed bytes differ: ${path}`, async t => {
    const { host, input } = await backendFixture(t, { tree(entries) {
      entries.splice(entries.findIndex(entry => entry.path === path), 1, { path, bytes: Buffer.from("substitution") });
    } });
    await assert.rejects(reconstructBackend(host, input), rejected);
  });
}

for (const path of [peer, "src/TYPES.ts", "SRC/extra.ts", "src/unexpected.test.ts", "src/auth.ts", "src/binary.js", "src/.env", "extra.ts"]) {
  test(`reject an additional, protected or ambiguous Git entry: ${path}`, async t => {
    const { host, input } = await backendFixture(t, { tree(entries) { entries.push({ path, bytes: Buffer.from("extra") }); } });
    await assert.rejects(reconstructBackend(host, input), rejected);
  });
}

for (const mode of ["120000", "160000", "100755"]) {
  test(`reject non-regular Git mode ${mode} even on an unchanged dependency`, async t => {
    const { host, input } = await backendFixture(t, { tree(entries) {
      entries.find(file => file.path === dependencies[0])!.mode = mode;
    } });
    await assert.rejects(reconstructBackend(host, input), rejected);
  });
}

test("missing required files, stale manifest claims and tampered loose objects fail closed", async t => {
  const missing = await backendFixture(t, { tree(entries) { entries.splice(entries.findIndex(row => row.path === peer), 1); } });
  await assert.rejects(reconstructBackend(missing.host, missing.input), rejected);
  const { host, input, git } = await backendFixture(t);
  const { review } = host;
  const files = review.baseline.files.map(file => file.path === peer ? { ...file, digest: sha256("incorrect") } : file);
  const stale = { ...review, baseline: { ...review.baseline, files } };
  await assert.rejects(reconstructBackend({ ...host, review: stale }, input), rejected);
  await appendFile(git.blobs.get(peer)!, "trailing data");
  await assert.rejects(reconstructBackend(host, input), rejected);
});

test("even a matching digest cannot narrow the fixed compiler project", async t => {
  const { host, input } = await backendFixture(t, { tsconfig: '{"compilerOptions":{"noEmit":true},"include":["tools.ts"]}' });
  await assert.rejects(reconstructBackend(host, input), rejected);
});

test("a hard-linked trusted test blob cannot be read", async t => {
  const { host, input, git } = await backendFixture(t);
  const path = git.blobs.get(backendTests[0])!;
  await link(path, `${path}.alias`);
  await assert.rejects(reconstructBackend(host, input), rejected);
});
