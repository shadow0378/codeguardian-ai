import assert from "node:assert/strict";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { verificationContext } from "../../../../../scripts/prepare-verification.js";
import { sha256 } from "../../../code-repair/workspace.js";
import { rehearseDockerProject, type DockerProjectHost } from "../docker.js";
import { dockerPolicy, treeDigest } from "../docker-profile.js";
import { dockerFixture, edited, mockImage, original } from "./docker-fixture.js";
import { fakeEngine } from "./fake-engine.js";

test("the staged trusted context contains only the reviewed manifests, definitions and recipe", async t => {
  const review = await verificationContext();
  const build = await verificationContext(true);
  assert.ok("context" in build && typeof build.context === "string");
  const { context, ...manifest } = build;
  t.after(() => rm(context, { recursive: true, force: true }));
  assert.deepEqual(manifest, review);
  assert.deepEqual((await readdir(context)).sort(), ["Dockerfile", "number.test.ts", "package-lock.json", "package.json",
    "reporter.mjs", "runner.mjs", "tsconfig.json"]);
});

// The container-only test is deliberately outside the normal TS and Node globs.
// Check the real test source against the fixture without running it on the host.
test("trusted image test typechecks with the synthetic module", () => {
  const testFile = join(process.cwd(), "docker/verification/number.test.ts");
  const module = join(process.cwd(), "docker/verification/number.ts").replaceAll("\\", "/");
  const options: ts.CompilerOptions = { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022,
    strict: true, skipLibCheck: true, noEmit: true, types: ["node"] };
  const host = ts.createCompilerHost(options);
  const { fileExists, getSourceFile } = host;
  host.fileExists = path => path === module || fileExists(path);
  host.getSourceFile = (path, version) => path === module ? ts.createSourceFile(path, original, version) : getSourceFile(path, version);
  const program = ts.createProgram([testFile], options, host);
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => d.messageText), []);
});

test("only the independently approved synthetic bytes enter distinct disposable containers; a mock cannot verify", async t => {
  const { host, input, git } = await dockerFixture(t);
  const cwd = process.cwd();
  const sentinel = new URL("../../../../../package.json", import.meta.url);
  const checkout = await readFile(sentinel);
  const blob = await readFile(git.blob.file);
  const fake = fakeEngine();
  const result = await rehearseDockerProject(host, input, fake.engine);
  assert.equal(result.outcome, "would-pass", JSON.stringify(result));
  assert.equal(result.kind, "mock-project-comparison/v1");
  assert.equal(result.verified, false);
  assert.equal(result.revisionBinding, host.artifact.bindingHash);
  assert.equal(result.binding?.baseCommit, git.commit.id);
  assert.equal(result.binding?.patchRef, input.change.patchRef);
  assert.equal(result.binding?.environmentDigest, dockerPolicy(mockImage).environmentDigest);
  assert.equal(result.binding?.baselineDigest, treeDigest(sha256(original), mockImage.definitionsDigest));
  assert.equal(result.binding?.candidateDigest, treeDigest(sha256(edited), mockImage.definitionsDigest));
  assert.deepEqual(result.candidate?.counts, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(fake.started, fake.removed);
  assert.equal(new Set(fake.started).size, 2);
  assert.ok(result.containers.every(row => row.removed && row.imageId === mockImage.imageId));
  assert.ok(result.containers.every(row => row.creation === "acknowledged" && row.removalStatus === 204));
  assert.deepEqual(fake.created.map(config => Buffer.from(config.Cmd[0], "base64").toString()), [original, edited]);
  for (const config of fake.created) {
    assert.equal(config.Image, mockImage.imageId);
    assert.deepEqual(config.Entrypoint, ["/usr/local/bin/node", "/project/runner.mjs"]);
    assert.equal(config.User, "10001:10001");
    assert.ok(config.NetworkDisabled);
    assert.deepEqual(config.Env.map(v => v.split("=")[0]), ["PATH", "HOME", "LANG", "TZ", "TMPDIR"]);
    const limits = config.HostConfig;
    assert.equal(limits.NetworkMode, "none");
    assert.equal(limits.Privileged, false);
    assert.equal(limits.ReadonlyRootfs, true);
    assert.deepEqual(limits.CapDrop, ["ALL"]);
    assert.deepEqual(limits.SecurityOpt, ["no-new-privileges"]);
    assert.ok(limits.Memory > 0 && limits.Memory === limits.MemorySwap && limits.NanoCpus > 0 && limits.PidsLimit > 0);
    assert.deepEqual(Object.keys(limits.Tmpfs), ["/tmp", "/project/input"]);
    assert.ok(!("Binds" in limits) && !("Mounts" in limits));
    assert.doesNotMatch(JSON.stringify(config), /docker\.sock|\.git|\.env|node_modules/);
  }
  assert.equal(process.cwd(), cwd);
  assert.deepEqual(await readFile(sentinel), checkout);
  assert.deepEqual(await readFile(git.blob.file), blob);
});

test("missing, stale, mismatched and structural-only authority stops before Docker", async t => {
  const { host, input, patch } = await dockerFixture(t);
  const { revision, artifact } = host;
  let calls = 0;
  const refuse = async (change: Partial<DockerProjectHost>, request = input) => {
    const result = await rehearseDockerProject({ ...host, ...change }, request, async () => { calls++; throw new Error(); });
    assert.equal(result.outcome, "rejected", JSON.stringify(result));
    assert.equal(result.verified, false);
  };
  await refuse({ revision: { ...revision, async approve() { return undefined; } } });
  await refuse({ revision: { ...revision, async approve(request, signal) {
    const approved = await revision.approve(request, signal);
    return approved && { ...approved, expiresAt: Date.now() - 1 };
  } } });
  await refuse({ revision: { ...revision, policy: { ...revision.policy, suiteHash: sha256("structural only") } } });
  await refuse({ runRoot: process.cwd() });
  await refuse({ scanHash: sha256("other scanner record") });
  await refuse({ artifact: { ...artifact, bindingHash: sha256("prior policy") } });
  await refuse({ artifact: { ...artifact, baseHash: sha256("other baseline") } });
  await refuse({ resolvePatch: () => patch + "extra" });
  await refuse({ image: { ...mockImage, imageId: `sha256:${sha256("replacement")}` } });
  await refuse({}, { ...input, change: { ...input.change, patchRef: `patch:sha256:${sha256("other")}` } });
  await refuse({}, { ...input, run: { ...input.run, baseCommit: "f".repeat(40) } });
  await refuse({ ...host, command: "untrusted" } as DockerProjectHost);
  assert.equal(calls, 0);
});

test("missing or floating image identities, untrusted labels and unavailable Docker never start a container", async t => {
  const { host, input } = await dockerFixture(t);
  for (const imageId of ["", "node:latest", "sha256:short"]) {
    const result = await rehearseDockerProject({ ...host, image: { ...mockImage, imageId } }, input, fakeEngine().engine);
    assert.equal(result.outcome, "unavailable");
    assert.equal(result.reason, "INVALID_IMAGE");
  }
  for (const [image, reason] of [["missing", "IMAGE_UNAVAILABLE"], ["wrong", "INVALID_IMAGE"],
    ["labels", "INVALID_IMAGE"], ["unavailable", "DOCKER_UNAVAILABLE"]] as const) {
    const fake = fakeEngine({ image });
    const result = await rehearseDockerProject(host, input, fake.engine);
    assert.equal(result.outcome, "unavailable");
    assert.equal(result.reason, reason);
    assert.equal(fake.created.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /private daemon/);
  }
});

type Scenario = NonNullable<Parameters<typeof fakeEngine>[0]>;
const scenarios: [string, Scenario, string][] = [
  ["compilation regression", { change(row, candidate) {
    if (candidate) row.compilation = { exitCode: 2, diagnostics: [sha256("diagnostic")] };
  } }, "REGRESSION"],
  ["test regression", { change(row, candidate) {
    if (candidate) { row.regression.exitCode = 1; row.regression.tests[0].status = "failed"; }
  } }, "REGRESSION"],
  ["failing baseline", { change(row) { row.compilation = { exitCode: 2, diagnostics: [sha256("existing")] }; } }, "BASELINE_FAILURE"],
  ["missing inventory", { change(row) { row.regression.tests = []; } }, "TEST_COUNT_CHANGED"],
  ["replaced test", { change(row) { row.regression.tests[0].id = sha256("other"); } }, "TEST_INVENTORY_CHANGED"],
  ["skipped test", { change(row) { row.regression.tests[0].status = "skipped"; } }, "SKIPPED_TESTS"],
  ["inconsistent outcome", { change(row) { row.regression.tests[0].status = "failed"; } }, "INVALID_RESULTS"],
  ["substituted candidate", { change(row, candidate) { if (candidate) row.hash = sha256(original); } }, "INVALID_RESULTS"],
  ["substituted baseline", { change(row) { row.hash = sha256(edited); } }, "INVALID_RESULTS"],
  ["extra success claim", { change(row) { Object.assign(row, { verified: true }); } }, "INVALID_RESULTS"],
  ["stderr is not evidence", { malformed: true }, "INVALID_RESULTS"],
  ["tool timeout", { exit: 124 }, "TIMEOUT"],
  ["runner interrupted before evidence", { exit: 125 }, "INFRASTRUCTURE_FAILURE"],
  ["claimed success with failing process", { exit: 1 }, "INVALID_RESULTS"],
  ["interrupted create", { lostCreate: true }, "INFRASTRUCTURE_FAILURE"],
  ["cleanup cannot be confirmed", { cleanupFailure: true }, "CLEANUP_UNCONFIRMED"]
];

test("inspect actual completion, validate the full inventory and dispose before advancing", async t => {
  const { host, input } = await dockerFixture(t);
  for (const [name, options, reason] of scenarios) {
    await t.test(name, async () => {
      const fake = fakeEngine(options);
      const result = await rehearseDockerProject(host, input, fake.engine);
      assert.notEqual(result.outcome, "would-pass");
      assert.equal("reason" in result && result.reason, reason, JSON.stringify(result));
      assert.equal(fake.created.length, ["REGRESSION", "BASELINE_FAILURE"].includes(reason) || name === "substituted candidate" ? 2 : 1);
      assert.equal(fake.removed.length, options.cleanupFailure ? 0 : fake.created.length);
      assert.ok(result.containers.every(row => row.removed === !options.cleanupFailure));
    });
  }
});

test("a definitive Docker create rejection never triggers removal by name", async t => {
  const { host, input } = await dockerFixture(t);
  for (const status of [400, 404, 409]) {
    const fake = fakeEngine();
    const calls: string[] = [];
    const result = await rehearseDockerProject(host, input, async (method, path, signal) => {
      calls.push(method);
      if (path.startsWith("/images/")) return fake.engine(method, path, signal);
      return { status, bytes: Buffer.from('{"message":"private daemon details"}') };
    });
    assert.equal(result.outcome, "unavailable");
    assert.equal(result.reason, "CREATE_REJECTED");
    const [row] = result.containers;
    assert.equal(row.creation, "rejected");
    assert.deepEqual(row.failure, { operation: "create", status, reason: "CREATE_REJECTED" });
    assert.equal(row.containerId, undefined);
    assert.equal(row.removed, false);
    assert.deepEqual(calls, ["GET", "POST"]);
    assert.doesNotMatch(JSON.stringify(result), /private daemon/);
  }
});

test("a missing name after an ambiguous create cannot prove cleanup or erase the first failure", async t => {
  const { host, input } = await dockerFixture(t);
  for (const [status, body, reason] of [
    [undefined, "", "INFRASTRUCTURE_FAILURE"], [500, '{"message":"private error"}', "INFRASTRUCTURE_FAILURE"],
    [200, "{}", "INFRASTRUCTURE_FAILURE"], [400, "not JSON", "INVALID_RESULTS"], [409, "{}", "INVALID_RESULTS"],
    [201, "{", "INVALID_RESULTS"], [201, "null", "INVALID_RESULTS"], [201, '{"Id":"short"}', "INVALID_RESULTS"]
  ] as const) {
    const fake = fakeEngine();
    const calls: string[] = [];
    const result = await rehearseDockerProject(host, input, async (method, path, signal) => {
      calls.push(method);
      if (path.startsWith("/images/")) return fake.engine(method, path, signal);
      if (method === "GET") return { status: 404, bytes: Buffer.alloc(0) };
      if (status === undefined) throw Object.assign(new Error("private error"), { code: "ECONNRESET" });
      return { status, bytes: Buffer.from(body) };
    });
    assert.equal(result.outcome, "unavailable");
    assert.equal(result.reason, "CLEANUP_UNCONFIRMED");
    const [row] = result.containers;
    assert.equal(row.creation, status === 201 ? "acknowledged" : "uncertain");
    assert.equal(row.failure?.reason, reason);
    assert.equal(row.failure?.operation, "create");
    assert.equal(row.failure?.status, status);
    if (!status) assert.equal(row.failure?.transport, "ECONNRESET");
    assert.equal(row.cleanupFailure?.status, 404);
    assert.equal(row.removed, false);
    assert.deepEqual(calls, ["GET", "POST", "GET"]);
    assert.doesNotMatch(JSON.stringify(result), /private error/);
  }
});

test("failed connection before create dispatch needs no cleanup, unlike a lost response", async t => {
  const { host, input } = await dockerFixture(t);
  const fake = fakeEngine();
  let calls = 0;
  const result = await rehearseDockerProject(host, input, async (method, path, signal) => {
    calls++;
    if (path.startsWith("/images/")) return fake.engine(method, path, signal);
    throw Object.assign(new Error("private pipe"), { syscall: "connect", code: "EACCES" });
  });
  assert.equal(result.outcome, "unavailable");
  assert.equal(result.reason, "DOCKER_UNAVAILABLE");
  assert.equal(result.containers[0].creation, "not-sent");
  assert.equal(result.containers[0].failure?.transport, "EACCES");
  assert.equal(result.containers[0].removed, false);
  assert.equal(calls, 2);
  assert.doesNotMatch(JSON.stringify(result), /private pipe/);
});

test("known ID absence, a raced removal and an unconfirmed DELETE have different evidence", async t => {
  const { host, input } = await dockerFixture(t);
  for (const scenario of ["absent", "race", "still present"]) {
    const fake = fakeEngine();
    let cleanup = false;
    const result = await rehearseDockerProject(host, input, async (method, path, signal, body) => {
      if (path.endsWith("/start")) {
        cleanup = true;
        return { status: 500, bytes: Buffer.alloc(0) };
      }
      if (cleanup && method === "GET" && scenario === "absent") return { status: 404, bytes: Buffer.alloc(0) };
      const response = await fake.engine(method, path, signal, body);
      if (method === "DELETE" && scenario === "race") response.status = 404;
      if (method === "GET" && fake.removed.length && scenario === "still present") response.status = 200;
      return response;
    });
    assert.equal(result.outcome, "unavailable");
    const uncertain = scenario === "still present";
    assert.equal(result.reason, uncertain ? "CLEANUP_UNCONFIRMED" : "INFRASTRUCTURE_FAILURE");
    const [row] = result.containers;
    assert.deepEqual(row.failure, { operation: "start", reason: "INFRASTRUCTURE_FAILURE", status: 500 });
    assert.equal(row.removed, !uncertain);
    assert.equal(row.removalStatus, scenario === "absent" ? undefined : scenario === "race" ? 404 : 204);
    assert.equal(row.cleanupFailure?.operation, uncertain ? "confirm" : undefined);
    assert.equal(fake.removed.length, scenario === "absent" ? 0 : 1);
  }
});

test("cancellation during create cannot suppress cleanup or impersonate a connect failure", async t => {
  const { host, input } = await dockerFixture(t);
  const controller = new AbortController();
  const fake = fakeEngine();
  const result = await rehearseDockerProject(host, input, async (...args) => {
    const response = await fake.engine(...args);
    if (response.status === 201) controller.abort({ syscall: "connect", code: "EACCES", message: "private reason" });
    return response;
  }, controller.signal);
  assert.equal(result.outcome, "incomplete");
  assert.equal(result.reason, "CANCELLED");
  const [row] = result.containers;
  assert.equal(row.creation, "acknowledged");
  assert.equal(row.failure?.reason, "ABORTED");
  assert.equal(row.removed, true);
  assert.deepEqual(fake.removed, [row.containerId]);
  assert.deepEqual(fake.started, []);
  assert.doesNotMatch(JSON.stringify(result), /private reason|EACCES/);
});

test("a slow create can finish past five seconds, but cancellation still bounds its drain to five seconds", async t => {
  const { host, input } = await dockerFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cancel of [false, true]) {
    const fake = fakeEngine();
    const controller = new AbortController();
    const aborted: boolean[] = [];
    const result = await rehearseDockerProject(host, input, async (...args) => {
      const response = await fake.engine(...args);
      if (response.status === 201) {
        // Reproduce the measured first and second create latencies without sleeping.
        t.mock.timers.tick(fake.created.length === 1 ? 10_906 : 270);
        if (cancel) {
          controller.abort();
          t.mock.timers.tick(4_999);
          aborted.push(args[2].aborted);
          t.mock.timers.tick(1);
          aborted.push(args[2].aborted);
          args[2].throwIfAborted();
        }
      }
      return response;
    }, controller.signal);
    assert.deepEqual(aborted, cancel ? [false, true] : []);
    assert.equal(result.outcome, cancel ? "incomplete" : "would-pass");
    assert.equal(result.verified, false);
    assert.equal(result.containers[0].creation, cancel ? "uncertain" : "acknowledged");
    assert.equal(fake.started.length, cancel ? 0 : 2);
    assert.equal(fake.removed.length, fake.created.length);
  }
});

test("the create deadline followed by a name lookup 404 retains TIMEOUT and fails closed", async t => {
  const { host, input } = await dockerFixture(t);
  const fake = fakeEngine();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const aborted: boolean[] = [];
  const result = await rehearseDockerProject(host, input, async (method, path, signal) => {
    if (path.startsWith("/images/")) return fake.engine(method, path, signal);
    if (method === "POST") {
      t.mock.timers.tick(19_999);
      aborted.push(signal.aborted);
      t.mock.timers.tick(1);
      aborted.push(signal.aborted);
      signal.throwIfAborted();
    }
    return { status: 404, bytes: Buffer.alloc(0) };
  });
  assert.deepEqual(aborted, [false, true]);
  assert.equal(result.outcome, "unavailable");
  assert.equal(result.reason, "CLEANUP_UNCONFIRMED");
  assert.equal(result.containers.length, 1);
  const [row] = result.containers;
  assert.equal(row.creation, "uncertain");
  assert.deepEqual(row.failure, { operation: "create", reason: "TIMEOUT" });
  assert.deepEqual(row.cleanupFailure, { operation: "locate", status: 404, reason: "CLEANUP_UNCONFIRMED" });
  assert.equal(row.containerId, undefined);
  assert.equal(row.removed, false);
});

test("a 204 DELETE without ID absence before the independent cleanup deadline cannot pass", async t => {
  const { host, input } = await dockerFixture(t);
  const fake = fakeEngine();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const aborted: boolean[] = [];
  const result = await rehearseDockerProject(host, input, async (...args) => {
    if (args[0] === "GET" && fake.removed.length) {
      t.mock.timers.tick(4_999);
      aborted.push(args[2].aborted);
      t.mock.timers.tick(1);
      aborted.push(args[2].aborted);
    }
    return fake.engine(...args);
  });
  assert.deepEqual(aborted, [false, true]);
  assert.equal(result.outcome, "unavailable");
  assert.equal(result.reason, "CLEANUP_UNCONFIRMED");
  assert.equal(result.containers.length, 1);
  const [row] = result.containers;
  assert.equal(row.removalStatus, 204);
  assert.equal(row.failure, undefined);
  assert.equal(row.cleanupFailure?.operation, "confirm");
  assert.equal(row.removed, false);
});

test("a timed-out create is recovered only by matching ownership; a failed removal retains both causes", async t => {
  const { host, input } = await dockerFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cleanupFailure of [false, true]) {
    const fake = fakeEngine({ cleanupFailure });
    const result = await rehearseDockerProject(host, input, async (...args) => {
      const response = await fake.engine(...args);
      if (response.status === 201) {
        t.mock.timers.tick(20_000);
        args[2].throwIfAborted();
      }
      return response;
    });
    assert.notEqual(result.outcome, "would-pass");
    assert.equal("reason" in result && result.reason, cleanupFailure ? "CLEANUP_UNCONFIRMED" : "TIMEOUT");
    const [row] = result.containers;
    assert.equal(row.creation, "uncertain");
    assert.equal(row.failure?.reason, "TIMEOUT");
    assert.ok(row.containerId);
    assert.equal(row.removed, !cleanupFailure);
    assert.equal(row.removalStatus, cleanupFailure ? 500 : 204);
    assert.equal(row.cleanupFailure?.operation, cleanupFailure ? "remove" : undefined);
    assert.deepEqual(fake.started, []);
  }
});

test("ownership mismatch blocks deletion and retains the original configuration failure", async t => {
  const { host, input } = await dockerFixture(t);
  const fake = fakeEngine({ unsafe(config) { config.Labels["codeguardian.disposable"] = "other-owner"; } });
  const result = await rehearseDockerProject(host, input, fake.engine);
  assert.equal(result.outcome, "unavailable");
  assert.equal(result.reason, "CLEANUP_UNCONFIRMED");
  const [row] = result.containers;
  assert.equal(row.failure?.reason, "UNSAFE_CONFIGURATION");
  assert.equal(row.cleanupFailure?.reason, "OWNERSHIP_MISMATCH");
  assert.equal(row.removed, false);
  assert.deepEqual(fake.started, []);
  assert.deepEqual(fake.removed, []);
});

test("reject effective configuration drift before start, then remove only the owned ID", async t => {
  const { host, input } = await dockerFixture(t);
  for (const unsafe of [config => { config.User = "0"; }, config => { config.HostConfig.NetworkMode = "host"; },
    config => { config.HostConfig.Privileged = true; }, config => { config.HostConfig.Memory = 0; },
    config => { config.Env.push("UNEXPECTED=value"); }, config => { config.Entrypoint = ["/bin/sh"]; },
    config => { Object.assign(config.HostConfig, { Binds: ["/host:/project"] }); }
  ] satisfies Scenario["unsafe"][]) {
    const fake = fakeEngine({ unsafe });
    const result = await rehearseDockerProject(host, input, fake.engine);
    assert.equal(result.outcome, "unavailable");
    assert.equal(result.reason, "UNSAFE_CONFIGURATION");
    assert.deepEqual(fake.started, []);
    assert.equal(fake.removed.length, 1);
  }
});

test("caller cancellation and a real pair deadline abort the wait, not cleanup", async t => {
  const { host, input } = await dockerFixture(t);
  const controller = new AbortController();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const cancel of [false, true]) {
    const fake = fakeEngine({ wait(signal) {
      if (cancel) controller.abort("private reason");
      else t.mock.timers.tick(dockerPolicy(mockImage).timeoutMs);
      assert.ok(signal.aborted);
    } });
    const result = await rehearseDockerProject(host, input, fake.engine, controller.signal);
    assert.equal(result.outcome, "incomplete");
    assert.equal(result.reason, cancel ? "CANCELLED" : "TIMEOUT");
    assert.equal(fake.started.length, 1);
    assert.deepEqual(fake.removed, fake.started);
    assert.doesNotMatch(JSON.stringify(result), /private reason/);
  }
  const fake = fakeEngine();
  const result = await rehearseDockerProject(host, input, fake.engine, controller.signal);
  assert.equal(result.outcome, "incomplete");
  assert.equal(result.reason, "CANCELLED");
  assert.deepEqual(fake.created, []);
});
