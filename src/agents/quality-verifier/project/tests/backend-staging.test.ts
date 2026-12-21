import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { validateSourceBinding } from "../../shared/binding.js";
import { createSourceManifest } from "../../shared/manifest.js";
import { backendBuildDigest, backendImageDefinition, prepareBackendImage, type BackendImageReview } from "../backend-image.js";
import { backendInventory, backendSources, backendTests, repairTarget } from "../backend-inventory.js";
import { backendLimits, prepareBackend } from "../backend-profile.js";
import { withBackendStaging, type BackendStage } from "../backend-staging.js";
import { backendFixture, edited, original, peer, sources } from "./backend-fixture.js";

const invalid = { code: "INVALID_BACKEND_STAGE", message: "Cannot establish the reviewed backend staging pair." };
const unconfirmed = { code: "BACKEND_CLEANUP_UNCONFIRMED", message: "Cannot confirm backend staging cleanup." };
const absent = (path: string) => assert.rejects(fs.lstat(path), { code: "ENOENT" });
const never = async () => { assert.fail("Unreviewed stage exposed"); };

async function fixture(t: TestContext, options: { baselineDigest?: string; before?: string; after?: string } = {}) {
  // Only the three fixed D3B.1 context blobs are reproduced, as in backend-image.test.ts.
  // Every source, regression, grant, artifact and loose object is synthetic.
  const files = await Promise.all(Object.keys(backendImageDefinition.context).map(async path => ({ path,
    bytes: Buffer.from((await fs.readFile(new URL(`../../../../../${path}`, import.meta.url), "utf8")).replaceAll("\r\n", "\n")) })));
  const { host, input, git } = await backendFixture(t, { imageContext: files, ...options });
  const plan = prepareBackend(host.review);
  const review: BackendImageReview = { backend: host.review, profile: plan.kind, suiteHash: plan.suiteHash,
    policyDigest: plan.policyDigest, preparationPolicy: backendImageDefinition.policy, platform: backendImageDefinition.platform,
    baseImageDigest: `sha256:${sha256("staging fixture only")}`, buildDefinitionDigest: backendBuildDigest };
  const { compiler, tests } = backendInventory(plan.baseCommit);
  const preparation = prepareBackendImage(review, { compiler, tests, files });
  return { host, input, git, review, plan, preparation };
}

test("two isolated complete trees preserve raw bytes, shared scope, patch and preparation identities and leave Git intact", async t => {
  const { host, input, git, review, plan, preparation } = await fixture(t);
  const blob = git.blobs.get(repairTarget)!;
  const stored = await fs.readFile(blob);
  const roots: string[] = [];
  const result = await withBackendStaging(host, input, review, async ({ baseline, candidate }) => {
    roots.push(baseline, candidate);
    assert.notEqual(baseline, candidate);
    assert.equal(dirname(baseline), dirname(candidate));
    for (const root of roots) {
      assert.ok(relative(git.root, root).startsWith(".."));
      const paths = (await fs.readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
        .map(entry => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/")).sort();
      assert.deepEqual(paths, [...backendSources, ...plan.inputs.map(pin => pin.path)].sort());
      assert.equal(await fs.readFile(join(root, repairTarget), "utf8"), root === baseline ? original : edited);
      assert.deepEqual(await fs.readFile(join(root, peer)), sources().find(file => file.path === peer)!.bytes);
      if (process.platform !== "win32") {
        assert.equal((await fs.stat(root)).mode & 0o077, 0);
        assert.equal((await fs.stat(join(root, peer))).mode & 0o377, 0);
      }
    }
    assert.notEqual((await fs.stat(join(baseline, peer), { bigint: true })).ino,
      (await fs.stat(join(candidate, peer), { bigint: true })).ino);
  });
  assert.equal(roots.length, 2);
  for (const root of roots) await absent(root);
  assert.deepEqual(await fs.readFile(blob), stored);
  assert.deepEqual(await fs.readdir(git.runRoot), []);
  assert.equal(result.preparationDigest, preparation.preparationDigest);
  assert.equal(result.baseline.files, plan.inputs.length + backendSources.length);
  assert.equal(result.candidate.files, result.baseline.files);
  assert.notEqual(result.candidate.digest, result.baseline.digest);
  assert.equal(result.baseline.manifestDigest, host.review.baseline.digest);
  assert.equal(result.candidate.manifestDigest, createSourceManifest(backendSources, sources(edited)).digest);
  assert.equal(result.binding.patchRef, input.change.patchRef);
  assert.equal(result.binding.candidateManifestDigest, result.candidate.manifestDigest);
  assert.equal(result.revisionBinding, host.artifact.bindingHash);
  assert.equal(result.verified || result.executionAuthorized || result.repairAuthorized, false);
  assert.equal(result.readOnlyRequired, true);
  assert.doesNotMatch(JSON.stringify(result), /guardian-stage-|parseInt\(/);
});

test("no staging from a prior grant, a supplied directory or a mismatched image review", async t => {
  const { host, input, git, review } = await fixture(t);
  const create = t.mock.method(fs, "mkdtemp");
  const denied = { ...host.revision, async approve() { return undefined; } };
  await assert.rejects(withBackendStaging({ ...host, revision: denied }, input, review, never), invalid);
  const injected = { ...host, root: git.root, files: sources() };
  await assert.rejects(withBackendStaging(injected, input, review, never), invalid);
  await assert.rejects(withBackendStaging(host, input, { ...review, suiteHash: sha256("other") }, never), invalid);
  await assert.rejects(withBackendStaging(host, input, { ...review, buildDefinitionDigest: sha256("other") }, never), invalid);
  assert.equal(create.mock.callCount(), 0);
});

test("even an independently approved stale manifest fails reconstruction before staging", async t => {
  const { host, input, review } = await fixture(t, { baselineDigest: sha256("stale") });
  const create = t.mock.method(fs, "mkdtemp");
  await assert.rejects(withBackendStaging(host, input, review, never), invalid);
  assert.equal(create.mock.callCount(), 0);
});

test("file count, individual bytes, total bytes and traversal fail before creation", async t => {
  const { host, input, review } = await fixture(t);
  const create = t.mock.method(fs, "mkdtemp");
  const [first, ...rest] = host.review.trusted;
  for (const trusted of [Array(backendLimits.files + 1).fill(first), [{ ...first, size: backendLimits.fileBytes + 1 }, ...rest],
    host.review.trusted.map(pin => ({ ...pin, size: backendLimits.fileBytes })), [{ ...first, path: "../outside.ts" }, ...rest]]) {
    const backend = { ...host.review, trusted };
    await assert.rejects(withBackendStaging({ ...host, review: backend }, input, { ...review, backend }, never), invalid);
  }
  assert.equal(create.mock.callCount(), 0);
});

async function overwrite(path: string, bytes: string) {
  await fs.chmod(path, 0o600);
  await fs.writeFile(path, bytes);
  if (process.platform !== "win32") await fs.chmod(path, 0o400);
}

const lf = { before: original.replaceAll("\r\n", "\n"), after: edited.replaceAll("\r\n", "\n") };

test("LF Git blobs, not CRLF checkout equivalents, determine both staged trees and the shared Sonar binding", async t => {
  const { host, input, review, plan } = await fixture(t, lf);
  const result = await withBackendStaging(host, input, review, async ({ baseline, candidate }) => {
    assert.deepEqual(await fs.readFile(join(baseline, repairTarget)), Buffer.from(lf.before));
    assert.deepEqual(await fs.readFile(join(candidate, repairTarget)), Buffer.from(lf.after));
  });
  const { run, task, change } = input;
  const attempt = { repository: run.repository, baseCommit: run.baseCommit, workflowRunId: run.workflowRunId,
    taskId: task.taskId, retryCount: task.retryCount, filePath: repairTarget, patchRef: change.patchRef, policyDigest: plan.policyDigest };
  assert.deepEqual(validateSourceBinding(attempt, backendSources, sources(lf.before), sources(lf.after), result.binding), result.binding);
  assert.throws(() => validateSourceBinding(attempt, backendSources, sources(original), sources(edited), result.binding));
});

for (const [phase, change, bytes] of [["baseline", "LF to CRLF", original], ["candidate", "CRLF to LF", lf.after]] as const) {
  test(`staged ${phase} rejects ${change} even when source text otherwise matches`, async t => {
    const { host, input, review } = await fixture(t, phase === "baseline" ? lf : {});
    let changed = false;
    await assert.rejects(withBackendStaging(host, input, review, async stage => {
      const path = join(stage[phase], repairTarget);
      const before = await fs.readFile(path);
      assert.deepEqual(before, Buffer.from(phase === "baseline" ? lf.before : edited));
      await overwrite(path, bytes);
      changed = true;
    }), invalid);
    assert.ok(changed);
  });
}

for (const [name, mutate] of [
  ["missing input", (root: string) => fs.unlink(join(root, peer))],
  ["same-size changed source", (root: string) => overwrite(join(root, repairTarget), edited.replace("[4]", "[3]"))],
  ["baseline substituted for candidate", (root: string) => overwrite(join(root, repairTarget), original)],
  ["changed regression", (root: string) => overwrite(join(root, backendTests[0]), "// reviewed regression test.\n")],
  ["oversized input", (root: string) => overwrite(join(root, peer), "x".repeat(backendLimits.fileBytes + 1))]
] as const) {
  test(`independent reread refuses ${name} and disposes both trees`, async t => {
    const { host, input, review } = await fixture(t);
    const roots: string[] = [];
    await assert.rejects(withBackendStaging(host, input, review, async stage => {
      await mutate(stage.candidate);
      roots.push(stage.baseline, stage.candidate);
    }), invalid);
    assert.equal(roots.length, 2);
    for (const root of roots) await absent(root);
  });
}

// The production boundary sanitizes callback errors. Keep setup failures visible to the test runner.
function linkFixture() {
  let failure: string | undefined;
  return {
    async create(action: Promise<void>) {
      try {
        await action;
      } catch (error) {
        const { code, syscall } = error as NodeJS.ErrnoException;
        failure = `Fixture ${syscall} failed: ${code}`;
        throw error;
      }
    },
    check(error: unknown) {
      if (failure) assert.fail(failure);
      return error;
    }
  };
}

for (const name of ["extra file", "wrong casing", "directory link", "same-byte replacement"]) {
  test(`${name} cannot pass or authorize recursive cleanup of an unowned entry`, async t => {
    const { host, input, review, git } = await fixture(t);
    const outside = join(git.runRoot, "keep");
    await fs.writeFile(outside, "untouched");
    let roots: BackendStage | undefined;
    let unexpected = "";
    const link = linkFixture();
    await assert.rejects(withBackendStaging(host, input, review, async stage => {
      const file = join(stage.baseline, peer);
      if (name === "directory link") {
        unexpected = join(stage.baseline, "unrelated");
        await link.create(fs.symlink(git.runRoot, unexpected, process.platform === "win32" ? "junction" : "dir"));
      } else if (name === "wrong casing") {
        unexpected = join(stage.baseline, "src/TYPES.ts");
        await fs.rename(file, `${file}.other`);
        await fs.rename(`${file}.other`, unexpected);
      } else if (name === "same-byte replacement") {
        unexpected = file;
        await fs.rename(file, join(git.runRoot, "moved"));
        await fs.copyFile(join(git.runRoot, "moved"), file);
      } else {
        unexpected = join(stage.baseline, "extra.ts");
        await fs.writeFile(unexpected, "unexpected");
      }
      roots = stage;
    }).catch(error => { throw link.check(error); }), unconfirmed);
    assert.ok(roots);
    await absent(roots.candidate);
    assert.equal(await fs.readFile(outside, "utf8"), "untouched");
    assert.ok(await fs.lstat(unexpected));
    await assert.rejects(roots.discard(), unconfirmed);
    // Only the test owns the injected entry. Remove it and the known empty parents explicitly.
    await fs.unlink(unexpected);
    if (dirname(unexpected) !== roots.baseline) await fs.rmdir(dirname(unexpected));
    await fs.rmdir(roots.baseline);
  });
}

test("a second link outside the tree invalidates the file without deleting the alias", async t => {
  const { host, input, review, git } = await fixture(t);
  const alias = join(git.runRoot, "alias");
  let linked = false;
  const link = linkFixture();
  await assert.rejects(withBackendStaging(host, input, review, async ({ baseline }) => {
    await link.create(fs.link(join(baseline, peer), alias));
    linked = true;
  }).catch(error => { throw link.check(error); }), invalid);
  assert.ok(linked);
  assert.equal((await fs.lstat(alias)).nlink, 1);
});

for (const reason of ["write failure", "cancellation"]) {
  test(`partial candidate ${reason} cleans both independent trees`, async t => {
    const { host, input, review } = await fixture(t);
    const controller = new AbortController();
    const create = t.mock.method(fs, "mkdtemp");
    const open = fs.open;
    let writes = 0;
    const failAt = host.review.trusted.length + backendSources.length + 3;
    t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
      if (args[1] === "wx" && ++writes === failAt) {
        if (reason === "write failure") throw new Error("private filesystem details");
        controller.abort();
      }
      return open(...args);
    });
    await assert.rejects(withBackendStaging(host, input, review, never, controller.signal), invalid);
    assert.equal(writes, failAt);
    assert.equal(create.mock.callCount(), 2);
    for (const call of create.mock.calls) await absent(String(await call.result));
  });
}

test("discard is repeatable, revokes the scope and does not follow replacement roots", async t => {
  const { host, input, review } = await fixture(t);
  let stage: BackendStage | undefined;
  await assert.rejects(withBackendStaging(host, input, review, async current => {
    await Promise.all([current.discard(), current.discard()]);
    stage = current;
  }), invalid);
  assert.ok(stage);
  await absent(stage.baseline);
  await absent(stage.candidate);
  await fs.mkdir(stage.baseline);
  try {
    await stage.discard();
    assert.ok((await fs.stat(stage.baseline)).isDirectory());
  } finally {
    await fs.rmdir(stage.baseline);
  }
});

test("exceptions and cancellation during inspection disclose no host detail and cannot strand a stage", async t => {
  const { host, input, review } = await fixture(t);
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const roots: string[] = [];
    await assert.rejects(withBackendStaging(host, input, review, async stage => {
      roots.push(stage.baseline, stage.candidate);
      if (!cancel) throw new Error(`sensitive callback: ${stage.candidate}`);
      controller.abort();
      await new Promise(() => {});
    }, controller.signal), invalid);
    assert.equal(roots.length, 2);
    for (const root of roots) await absent(root);
  }
});
