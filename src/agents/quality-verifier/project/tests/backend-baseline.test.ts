import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import { sha256 } from "../../../code-repair/workspace.js";
import { validateSourceManifest } from "../../shared/manifest.js";
import { prepareBaseline, type BaselineReview } from "../../sonar/baseline.js";
import type { BaselineSourceView, MockHandoffHost } from "../../sonar/handoff.js";
import { verificationDestination } from "../../sonar/scanner.js";
import { pins } from "../../sonar/tests/simulation.js";
import { VerificationFailure } from "../../workspace.js";
import type { BaselineSourceApproval, BaselineSourceHost } from "../backend.js";
import { backendSources, backendTests, repairTarget } from "../backend-inventory.js";
import { backendRepository } from "../backend-profile.js";
import { backendTreeDigest, createBaselineProvider } from "../backend-staging.js";
import { baselineFixture, original, peer, reviewFor, sources } from "./backend-fixture.js";

const invalid = { code: "INVALID_BASELINE_SOURCE" };
const unconfirmed = { code: "BACKEND_CLEANUP_UNCONFIRMED" };
const absent = (path: string) => assert.rejects(fs.lstat(path), { code: "ENOENT" });
const lf = original.replaceAll("\r\n", "\n");
const signal = new AbortController().signal;

async function setup(t: TestContext, options?: Parameters<typeof baselineFixture>[1]) {
  const { git, manifest, owner } = await baselineFixture(t, options);
  const review: BaselineReview = { operationId: "project-source", repository: backendRepository, baseCommit: git.commit.id,
    manifest, destination: verificationDestination(pins, manifest.inventoryDigest), buildMarker: true,
    notBefore: Date.now(), expiresAt: Date.now() + 60_000,
    target: { filePath: repairTarget, rule: "typescript:S7773", line: 2, occurrenceDigest: sha256("test occurrence") } };
  const request = prepareBaseline(review, pins)!;
  const identity: BaselineSourceView["identity"] = { kind: "immutable-git-baseline/v1", repository: review.repository,
    baseCommit: review.baseCommit, manifestDigest: manifest.digest, requestDigest: request.requestDigest };
  const host = owner(request.requestDigest);
  const create = t.mock.method(fs, "mkdtemp");
  const root = async () => String(await create.mock.calls[0].result);
  return { git, manifest, identity, host, create, root };
}

for (const algorithm of ["sha1", "sha256"] as const) {
  test(`${algorithm}: only the raw shared Git projection is staged, copied, revoked and disposed once`, async t => {
    const before = algorithm === "sha1" ? lf : original;
    const { git, manifest, identity, host, create, root } = await setup(t, { algorithm, before });
    // A reviewed support name is required in the tree, but opening its blob is outside this grant.
    await fs.unlink(git.blobs.get(backendTests[0])!);
    const approve = t.mock.fn(host.approve);
    const provide: MockHandoffHost["withBaseline"] = createBaselineProvider({ ...host, approve });
    let retained!: BaselineSourceView;
    let lease!: AbortSignal;
    let visits = 0;
    const replay = () => provide(identity, async () => { visits++; }, signal);
    const status = await provide(identity, async (view, active) => {
      visits++;
      retained = view;
      lease = active;
      assert.deepEqual(Reflect.ownKeys(view), ["identity", "readAll"]);
      assert.deepEqual(view.identity, identity);
      assert.ok(Object.isFrozen(view) && Object.isFrozen(view.identity) && !active.aborted);
      const stage = await root();
      const paths = (await fs.readdir(stage, { recursive: true, withFileTypes: true })).filter(row => row.isFile())
        .map(row => relative(stage, join(row.parentPath, row.name)).replaceAll("\\", "/")).sort();
      assert.deepEqual(paths, backendSources);
      const first = view.readAll(active);
      await assert.rejects(view.readAll(signal), invalid);
      const entries = await first;
      assert.ok(entries.every(row => row.kind === "file" && row.links === 1));
      assert.deepEqual(entries.map(({ path, bytes }) => ({ path, bytes: Buffer.from(bytes) })), sources(before));
      entries[0].bytes.fill(0);
      const next = await view.readAll(active);
      const files = next.map(({ path, bytes }) => ({ path, bytes }));
      assert.deepEqual(validateSourceManifest(backendSources, files, manifest), manifest);
      await assert.rejects(replay(), unconfirmed);
    }, signal);
    assert.equal(status, "disposed");
    assert.ok(lease.aborted);
    await assert.rejects(retained.readAll(signal), invalid);
    await absent(await root());
    await replay();
    assert.equal(visits, 1);
    assert.equal(approve.mock.callCount(), 1);
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual(await fs.readdir(git.runRoot), []);
  });
}

test("neither a caller identity nor a different digest domain authorizes the baseline", async t => {
  const { host, identity, manifest, create } = await setup(t);
  const fullTree = backendTreeDigest([...manifest.files, ...reviewFor(identity.baseCommit).trusted]
    .sort((a, b) => a.path < b.path ? -1 : 1));
  let visits = 0;
  for (const change of [{ kind: "candidate" }, { repository: "other/repo" }, { baseCommit: "HEAD" },
    { baseCommit: identity.baseCommit.toUpperCase() }, { baseCommit: "b".repeat(40) }, { manifestDigest: fullTree },
    { manifestDigest: sha256("execution expectations") }, { requestDigest: sha256("other observation") },
    { manifestDigest: manifest.inventoryDigest }, { requestDigest: "" }, { patchRef: "not a grant" }]) {
    await createBaselineProvider(host)(Object.assign({}, identity, change), async () => { visits++; }, signal);
  }
  assert.equal(visits, 0);
  assert.equal(create.mock.callCount(), 0);
});

test("only the independent, fresh, purpose-specific project approval can open a stage", async t => {
  const { host, identity, manifest, create } = await setup(t);
  let visits = 0;
  const refuse = async (owner: BaselineSourceHost) => {
    await createBaselineProvider(owner)(identity, async () => { visits++; }, signal);
  };
  await refuse({ ...host, async approve() { return undefined; } });
  await refuse({ ...host, objectRoot: host.runRoot });
  await refuse({ ...host, runRoot: host.objectRoot });
  await refuse(Object.assign({}, host, { resolvePatch() {} }));
  const stale = await host.approve("stale-challenge", signal);
  await refuse({ ...host, async approve() { return stale; } });
  const [first, ...rest] = manifest.files;
  for (const change of [{ approved: false }, { purpose: "verify" }, { purpose: "repair" }, { candidate: {} },
    { executionAuthorized: true }, { repository: "wrong/repo" }, { baseCommit: "b".repeat(64) },
    { requestDigest: sha256("different") }, { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 600_000 },
    { manifest: { ...manifest, digest: sha256("stale") } }, { manifest: { ...manifest, inventoryDigest: sha256("wrong scope") } },
    ...[rest, [first, first, ...rest.slice(1)], [{ ...first, path: "../outside.ts" }, ...rest],
      [{ ...first, digest: sha256("substituted") }, ...rest]].map(files => ({ manifest: { ...manifest, files } }))]) {
    await refuse({ ...host, async approve(challenge, active) {
      return Object.assign({}, await host.approve(challenge, active), change) as BaselineSourceApproval;
    } });
  }
  assert.equal(visits, 0);
  assert.equal(create.mock.callCount(), 0);
});

for (const problem of ["missing", "unexpected", "duplicate", "case alias", "symlink", "submodule", "CRLF conversion"]) {
  test(`refuse ${problem} in the immutable Git tree before staging`, async t => {
    const { host, identity, create } = await setup(t, { before: lf, tree(entries) {
      const index = entries.findIndex(row => row.path === repairTarget);
      const entry = entries[index];
      if (problem === "missing") entries.splice(index, 1);
      if (problem === "unexpected") entries.push({ ...entry, path: "src/unreviewed.ts" });
      if (problem === "duplicate") entries.push(entry);
      if (problem === "case alias") entries.push({ ...entry, path: "src/agents/task-planner/POLICY.ts" });
      if (problem === "symlink" || problem === "submodule") entry.mode = problem === "symlink" ? "120000" : "160000";
      if (problem === "CRLF conversion") entries[index] = { ...entry, bytes: Buffer.from(original) };
    } });
    let visited = false;
    await createBaselineProvider(host)(identity, async () => { visited = true; }, signal);
    assert.equal(visited, false);
    assert.equal(create.mock.callCount(), 0);
  });
}

test("cancellation before or during approval cannot acquire a source", async t => {
  const { host, identity, create } = await setup(t);
  const controller = new AbortController();
  const approve = t.mock.fn(async () => {
    controller.abort();
    return new Promise<never>(() => {});
  });
  const owner = { ...host, approve };
  let visits = 0;
  for (const cancel of [AbortSignal.abort(), controller.signal]) {
    await createBaselineProvider(owner)(identity, async () => { visits++; }, cancel);
  }
  assert.equal(approve.mock.callCount(), 1);
  assert.equal(visits, 0);
  assert.equal(create.mock.callCount(), 0);
});

for (const reason of ["cancellation", "write failure"]) {
  test(`partial baseline acquisition on ${reason} releases only its own files`, async t => {
    const { host, identity, root } = await setup(t);
    const controller = new AbortController();
    const open = fs.open;
    let writes = 0;
    let visited = false;
    t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
      if (args[1] === "wx" && ++writes === 3) {
        if (reason === "write failure") throw new Error("private filesystem details");
        controller.abort();
      }
      return open(...args);
    });
    await createBaselineProvider(host)(identity, async () => { visited = true; }, controller.signal);
    assert.equal(writes, 3);
    assert.equal(visited, false);
    await absent(await root());
  });
}

test("an expired owner grant blocks new reads even before the lease timer fires", async t => {
  const { host, identity, root } = await setup(t);
  let expired = false;
  await assert.rejects(createBaselineProvider(host)(identity, async (view, active) => {
    const later = Date.now() + 60_001;
    t.mock.method(Date, "now", () => later);
    await assert.rejects(view.readAll(active), invalid);
    expired = true;
  }, signal), invalid);
  assert.ok(expired);
  await absent(await root());
});

test("visitor failure revokes before removal and never leaks private details", async t => {
  const { host, identity, root } = await setup(t);
  let retained!: BaselineSourceView;
  let lease!: AbortSignal;
  let revokedBeforeUnlink = true;
  const unlink = fs.unlink;
  t.mock.method(fs, "unlink", async (path: string) => {
    revokedBeforeUnlink &&= lease.aborted;
    await unlink(path);
  });
  await assert.rejects(createBaselineProvider(host)(identity, async (view, active) => {
    retained = view;
    lease = active;
    throw new Error(`private failure: ${await root()}`);
  }, signal), { ...invalid, message: "Cannot confirm immutable baseline source." });
  assert.ok(revokedBeforeUnlink && lease.aborted);
  await assert.rejects(retained.readAll(signal), invalid);
  await absent(await root());
});

for (const outcome of ["success", "visitor failure", "cancellation", "rejected disposal"]) {
  test(`unconfirmed cleanup vetoes ${outcome} and keeps ownership outstanding`, async t => {
    const { host, identity, root } = await setup(t);
    const provide = createBaselineProvider(host);
    const controller = new AbortController();
    const rmdir = fs.rmdir;
    let retained!: BaselineSourceView;
    let lease!: AbortSignal;
    let interrupted = false;
    const result = provide(identity, async (view, active) => {
      retained = view;
      lease = active;
      const stage = await root();
      t.mock.method(fs, "rmdir", async (path: string) => {
        if (path === stage && outcome !== "rejected disposal") {
          interrupted = true;
          throw new Error("private removal failure"); // OwnedTree returns false.
        }
        await rmdir(path);
        if (outcome === "rejected disposal" && path === join(stage, "src")) {
          // Fail the disposal deadline check outside the per-entry filesystem catch.
          t.mock.method(performance, "now", () => {
            interrupted = true;
            throw new Error("private clock failure");
          }, { times: 1 });
        }
      });
      if (outcome === "visitor failure") throw new Error("private visitor failure");
      if (outcome === "cancellation") controller.abort();
    }, controller.signal);
    await assert.rejects(result, (error: unknown) => {
      assert.ok(error instanceof VerificationFailure);
      assert.equal(error.code, unconfirmed.code);
      assert.equal(error.message, "Cannot confirm backend staging cleanup.");
      if (outcome === "visitor failure") {
        assert.ok(error.cause instanceof VerificationFailure);
        assert.equal(error.cause.code, invalid.code);
        assert.equal(error.cause.message, "Cannot confirm immutable baseline source.");
      } else assert.equal(error.cause, undefined);
      return true;
    });
    assert.ok(interrupted && lease.aborted);
    await assert.rejects(retained.readAll(signal), invalid);
    await assert.rejects(provide(identity, async () => assert.fail("Repeated visit"), signal), unconfirmed);
    await rmdir(await root());
  });
}

test("cancellation drains an unawaited open read before cleanup and disables the retained reader", async t => {
  const { host, identity, root } = await setup(t);
  const controller = new AbortController();
  let retained!: BaselineSourceView;
  let pending!: ReturnType<BaselineSourceView["readAll"]>;
  let settled = false;
  let earlyCleanup = false;
  const unlink = fs.unlink;
  t.mock.method(fs, "unlink", async (path: string) => {
    if (!settled) earlyCleanup = true;
    await unlink(path);
  });
  const status = await createBaselineProvider(host)(identity, async view => {
    retained = view;
    const open = fs.open;
    t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      controller.abort();
      return handle;
    });
    pending = view.readAll(signal);
    void pending.catch(() => { settled = true; });
    await new Promise(() => {});
  }, controller.signal);
  assert.equal(status, "disposed");
  assert.ok(controller.signal.aborted && settled && !earlyCleanup);
  await assert.rejects(pending, invalid);
  await assert.rejects(retained.readAll(signal), invalid);
  await absent(await root());
});

test("owner remeasurement vetoes mutation after both successful consumer reads", async t => {
  const { host, identity, root } = await setup(t);
  let changed = false;
  await assert.rejects(createBaselineProvider(host)(identity, async (view, active) => {
    await view.readAll(active);
    await view.readAll(active);
    const file = join(await root(), repairTarget);
    await fs.chmod(file, 0o600);
    await fs.writeFile(file, original.replace("[4]", "[3]"));
    if (process.platform !== "win32") await fs.chmod(file, 0o400);
    changed = true;
  }, signal), invalid);
  assert.ok(changed);
  await absent(await root());
});

test("a same-byte replacement blocks confirmation; repeated calls cannot clean up someone else's file", async t => {
  const { host, identity, git, root } = await setup(t);
  const provide = createBaselineProvider(host);
  const moved = join(git.runRoot, "owned");
  let replacement = "";
  await assert.rejects(provide(identity, async () => {
    const file = join(await root(), peer);
    await fs.rename(file, moved);
    await fs.copyFile(moved, file);
    replacement = file;
  }, signal), unconfirmed);
  assert.ok(replacement);
  let repeated = false;
  await assert.rejects(provide(identity, async () => { repeated = true; }, signal), unconfirmed);
  assert.equal(repeated, false);
  assert.deepEqual(await fs.readFile(replacement), await fs.readFile(moved));
  await fs.unlink(replacement);
  await fs.rmdir(dirname(replacement));
  await fs.rmdir(await root());
});

test("a hard link from the private baseline to an external alias fails without removing the alias", async t => {
  const { host, identity, git, root } = await setup(t);
  const alias = join(git.runRoot, "alias");
  let failure: unknown;
  const result = createBaselineProvider(host)(identity, async () => {
    try {
      await fs.link(join(await root(), peer), alias);
    } catch (error) {
      failure = error;
      throw error;
    }
  }, signal);
  await assert.rejects(result, invalid);
  assert.ifError(failure);
  assert.equal((await fs.lstat(alias)).nlink, 1);
  await absent(await root());
});
