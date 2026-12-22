import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { sha256 } from "../../../code-repair/workspace.js";
import { backendBuildControls, backendBuildDigest, backendImageDefinition, prepareBackendImage, type BackendImageReview } from "../backend-image.js";
import { backendInventory, backendSources, repairTarget, validateBackendInventory } from "../backend-inventory.js";
import { prepareBackend, type BackendReview } from "../backend-profile.js";
import { createBaselineAcquisition, reconstructBackend } from "../backend.js";
import { dockerPolicy, dockerSuiteHash, imageLabels, validImage } from "../docker-profile.js";
import { backendFixture, baselineFixture, reviewFor } from "./backend-fixture.js";
import { mockImage } from "./docker-fixture.js";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const revision = "a".repeat(40);
const merge = "504563d47a25449b6ac62be4c8d52d075e3a9c33";
const paths = ["package-lock.json", "package.json", "tsconfig.json"];

// Synthetic review only. Reproduce the Git fixture on autocrlf test hosts;
// the production comparison must reject even a line-ending substitution.
async function fixture() {
  const files = await Promise.all(paths.map(async path => ({ path,
    bytes: Buffer.from((await readFile(join(root, path), "utf8")).replaceAll("\r\n", "\n")) })));
  const backend = reviewFor(revision);
  const trusted = backend.trusted.map(pin => {
    const file = files.find(row => row.path === pin.path);
    return file ? { path: pin.path, size: file.bytes.length, digest: sha256(file.bytes) } : pin;
  });
  const { compiler, tests } = backendInventory(revision);
  return { review: reviewOf({ ...backend, trusted }), inputs: { compiler, tests, files } };
}

function reviewOf(backend: BackendReview): BackendImageReview {
  const { suiteHash, policyDigest } = prepareBackend(backend);
  return { backend, profile: "codeguardian-backend/v2", suiteHash, policyDigest, platform: "linux/amd64",
    preparationPolicy: "backend-image-preparation/v1", baseImageDigest: `sha256:${sha256("synthetic base only")}`,
    buildDefinitionDigest: backendBuildDigest };
}

test("reviewed scope matches the TypeScript project and all backend test entries without granting discovery authority", async () => {
  const { inputs } = await fixture();
  const config = inputs.files[2].bytes;
  assert.equal(sha256(config), backendImageDefinition.context["tsconfig.json"]);
  const project = ts.parseJsonConfigFileContent(JSON.parse(config.toString()), ts.sys, root);
  assert.deepEqual(project.errors, []);
  const compiler = project.fileNames.map(name => relative(root, name).replaceAll("\\", "/"));
  const tests = (await readdir(join(root, "src"), { recursive: true })).filter(name => name.endsWith(".test.ts"))
    .map(name => `src/${name.replaceAll("\\", "/")}`);
  validateBackendInventory(revision, compiler, tests);
  assert.equal(compiler.length, 179);
  assert.equal(tests.length, 52);
  assert.deepEqual(runnerPaths.filter(path => tests.includes(path)), [runnerTest]);
  assert.ok(runnerPaths.every(path => compiler.includes(path) && !backendSources.includes(path)));
  assert.deepEqual(compiler.filter(path => !backendInventory(revision).definitions.includes(path)).sort(), backendSources);
  assert.ok(tests.includes(providerTest) && compiler.includes(providerTest) && !backendSources.includes(providerTest));
  assert.ok(compiler.includes(handoff) && backendInventory(revision).definitions.includes(handoff));
  assert.ok(!tests.includes(handoff) && !backendSources.includes(handoff));
  assert.ok(tests.includes(evidencePaths[2]));
  assert.ok(evidencePaths.every(path => compiler.includes(path) && !backendSources.includes(path)));
  assert.ok(tests.includes(baselinePaths[1]));
  assert.ok(baselinePaths.every(path => !backendSources.includes(path)));
  assert.equal(backendSources.length, 67);
  assert.ok(backendSources.includes(repairTarget));
  assert.ok(!backendSources.some(path => /backend-image|sonar\/(scanner|acquisition|main-context|lifecycle|controlled|transport)\.ts/.test(path)));
});

const stagingPaths = ["src/agents/quality-verifier/project/backend-staging.ts",
  "src/agents/quality-verifier/project/tests/backend-staging.test.ts"];

const baselinePaths = ["src/agents/quality-verifier/sonar/baseline.ts",
  "src/agents/quality-verifier/sonar/tests/baseline.test.ts"];

const evidencePaths = ["src/agents/quality-verifier/project/backend-evidence.ts",
  "src/agents/quality-verifier/project/backend-execution.ts", "src/agents/quality-verifier/project/tests/backend-evidence.test.ts"];

const handoff = "src/agents/quality-verifier/sonar/handoff.ts";
const providerTest = "src/agents/quality-verifier/project/tests/backend-baseline.test.ts";
const runnerTest = "src/agents/quality-verifier/project/tests/backend-runner.test.ts";
const runnerPaths = [runnerTest, "src/agents/quality-verifier/project/backend-reporter.ts",
  "src/agents/quality-verifier/project/backend-runner.ts", "src/agents/quality-verifier/project/backend-supervisor.ts",
  "src/agents/quality-verifier/project/tests/runner-cases.ts", "src/agents/quality-verifier/project/tests/runner-child.ts"].sort();
const sinceHandoff = [providerTest, ...runnerPaths].sort();
const sinceBaseline = [...evidencePaths, handoff, ...sinceHandoff].sort();

for (const [label, commit, compilerCount, testCount, additions] of [
  ["PR #32", "3f631448b02bd46bc4a58c09cd03c2a371cfbcf7", 164, 47, [...stagingPaths, ...baselinePaths, ...sinceBaseline].sort()],
  ["PR #33", "5d9ec8dd4873ec61eab28409b4b1b93f000a6b01", 166, 48, [...baselinePaths, ...sinceBaseline].sort()],
  ["PR #34", "9589a7e6e06f4cb64e35d7e5bed9958e59ffe739", 168, 49, sinceBaseline],
  ["Reconciled handoff", "fb43a15bfd0a09ec9dff9675dc97eb02fd86aa0d", 172, 50, sinceHandoff],
  ["Baseline source provider", "e9d5d7639c5bedfe19ca533cc29426452e2919bb", 173, 51, runnerPaths]
] as const) {
  test(`${label} retains its exact reviewed profile without accepting a downgrade`, () => {
    const { compiler, tests } = backendInventory(commit);
    assert.equal(compiler.length, compilerCount);
    assert.equal(tests.length, testCount);
    assert.ok(tests.includes("src/agents/quality-verifier/sonar/tests/controlled.test.ts"));
    assert.deepEqual(backendInventory(revision).compiler.filter(path => !compiler.includes(path)), additions);
    assert.ok(additions.every(path => !backendSources.includes(path)));
    const review = reviewFor(commit);
    const historical = { ...review, trusted: review.trusted.filter(pin => !additions.includes(pin.path)),
      cases: review.cases.filter(row => !additions.includes(row.path)) };
    assert.deepEqual(prepareBackend(historical).regression.slice(5), tests);
    assert.throws(() => prepareBackend(review));
    assert.throws(() => prepareBackend({ ...historical, baseCommit: revision }));
    assert.throws(() => validateBackendInventory(revision, compiler, tests));
  });
}

test("only the PR #30 merge admits the pre-preparation layout, including scanner support and regressions", () => {
  const { compiler, tests, definitions } = backendInventory(merge);
  assert.equal(compiler.length, 159);
  assert.equal(tests.length, 45);
  assert.ok(tests.includes("src/agents/quality-verifier/sonar/tests/scanner.test.ts"));
  assert.ok(definitions.includes("src/agents/quality-verifier/sonar/main-context.ts"));
  const review = reviewFor(merge);
  assert.throws(() => prepareBackend(review));
  const addedSinceMerge = new Set([
    ...stagingPaths, ...baselinePaths, ...sinceBaseline,
    "src/agents/quality-verifier/project/backend-image.ts", "src/agents/quality-verifier/project/tests/backend-image.test.ts",
    "src/agents/quality-verifier/sonar/controlled.ts", "src/agents/quality-verifier/sonar/transport.ts",
    "src/agents/quality-verifier/sonar/tests/controlled.test.ts"
  ]);
  const historical = { ...review, trusted: review.trusted.filter(pin => !addedSinceMerge.has(pin.path)),
    cases: review.cases.filter(row => !addedSinceMerge.has(row.path)) };
  assert.deepEqual(prepareBackend(historical).regression.slice(5), tests);
  assert.throws(() => prepareBackend({ ...historical, baseCommit: revision }));
  assert.throws(() => validateBackendInventory(revision, compiler, tests));
  assert.throws(() => backendInventory("main"));
});

test("reconstruction recognizes the two new Sonar documents without exporting them or broadening repair scope", async t => {
  const { host, input } = await backendFixture(t, { tree(entries) {
    for (const name of ["ACQUISITION.md", "SCANNER.md"]) {
      entries.push({ path: `src/agents/quality-verifier/sonar/${name}`, bytes: Buffer.from("not an input") });
    }
  } });
  const pair = await reconstructBackend(host, input);
  assert.deepEqual(pair.sources("baseline").map(file => file.path), backendSources);
  assert.equal(pair.binding.filePath, repairTarget);
  assert.equal(pair.verified, false);
});

// The staged regression tree deliberately has no builder controls. Model the exact Git
// references without supplying their blobs: only baseline observation may accept this.
const directory = [
  ["Dockerfile", "51b7860c9a487a80b437d4e36d8e0623f4283d5956d4067dc33c8dcc4c93cef2"],
  ["Dockerfile.dockerignore", "6263fd4bbd40011e95c58cb5fc227f22cdeb40cca7ac77893da125c8447d3ded"],
  ["README.md", "96369e66c3da433dfa616f865b7e5fe933474d36c29347be83e2490afb8cf48e"]
].map(([name, missingBlobId]) => ({ path: `docker/backend/${name}`, missingBlobId, bytes: Buffer.alloc(0) }));

async function observe(t: import("node:test").TestContext, files: readonly { path: string; bytes: Buffer; mode?: string; missingBlobId?: string }[]) {
  const { git, manifest, owner } = await baselineFixture(t, { tree(entries) { entries.push(...files); } });
  const requestDigest = sha256("offline observation");
  const host = owner(requestDigest);
  return createBaselineAcquisition(host)({ kind: "immutable-git-baseline/v1", repository: host.repository,
    baseCommit: git.commit.id, manifestDigest: manifest.digest, requestDigest }, new AbortController().signal);
}

test("exact backend directory and absent historical directory preserve the source-only grant", async t => {
  const historical = await observe(t, []);
  const current = await observe(t, directory);
  assert.ok(historical && current);
  assert.deepEqual(current.baseline, historical.baseline);
  assert.deepEqual(current.sources.map(file => file.path), backendSources);
  const { host, input } = await backendFixture(t, { tree(entries) { entries.push(...directory); } });
  // A matching tree alone cannot substitute for the raw control blobs in a paired review.
  await assert.rejects(reconstructBackend(host, input), { code: "INVALID_BACKEND_INPUT" });
});

test("only the exact regular backend entries are recognized, including both control identities", async t => {
  const [recipe, filter, doc] = directory;
  for (const files of [
    [recipe, filter], [recipe, doc], [filter, doc],
    ...directory.map(entry => directory.map(file => file === entry ? { path: file.path, bytes: Buffer.from("changed") } : file)),
    ...["docker/backend/extra", "docker/backend/sub/file", "docker/backend/../escape", "docker/other/file",
      "docker/backend/dockerfile", recipe.path].map(path => [...directory, { ...recipe, path }]),
    [{ ...recipe, path: "docker/Backend/Dockerfile" }, filter, doc],
    ...["120000", "160000", "100755"].map(mode => [{ ...recipe, mode }, filter, doc])
  ]) assert.equal(await observe(t, files), undefined);
});

test("builder controls cannot extend v1 context, compiler inventory, repair scope or execution authority", async () => {
  const { review, inputs } = await fixture();
  assert.deepEqual(backendBuildControls.map(pin => pin.name), ["Dockerfile", "Dockerfile.dockerignore"]);
  assert.equal(backendBuildDigest, "89978f30925ea782c6cd579b1b53638f8dd226bf6e18d08e930b420ed083414e");
  assert.deepEqual([backendImageDefinition.tools.node, backendImageDefinition.tools.npm], ["24.18.0", "12.2.3"]);
  const plan = prepareBackend(review.backend);
  for (const { path, bytes } of directory) {
    assert.ok(!backendSources.includes(path) && !plan.inputs.some(pin => pin.path === path));
    assert.throws(() => prepareBackendImage(review, { ...inputs, files: [...inputs.files, { path, bytes }] }));
    assert.throws(() => validateBackendInventory(revision, [...inputs.compiler, path], inputs.tests));
  }
  assert.throws(() => prepareBackendImage(review, { ...inputs, controls: backendBuildControls } as typeof inputs));
  assert.equal(prepareBackendImage(review, inputs).executionAuthorized, false);
});

test("a deterministic reviewed preparation grants neither an image nor execution or repair", async () => {
  const { review, inputs } = await fixture();
  const result = prepareBackendImage(review, inputs);
  assert.deepEqual(prepareBackendImage(review, { ...inputs, compiler: [...inputs.compiler].reverse(),
    tests: [...inputs.tests].reverse() }), result);
  assert.equal(result.image, "unavailable");
  assert.equal(result.independentImageReviewRequired, true);
  assert.equal(result.verified || result.executionAuthorized || result.repairAuthorized, false);
  assert.ok(!("imageId" in result || "sources" in result || "execute" in result));
  assert.ok(!JSON.stringify(result).includes("node_modules"));
  assert.deepEqual([result.lockfileDigest, result.manifestDigest, result.compilerDigest], inputs.files.map(f => sha256(f.bytes)));
  assert.deepEqual(backendImageDefinition.install, ["npm", "ci", "--include=dev", "--include=optional", "--ignore-scripts",
    "--no-audit", "--no-fund"]);
  assert.equal(backendImageDefinition.runtimeInstall, false);
  assert.ok([result, backendImageDefinition, backendImageDefinition.install, backendImageDefinition.tools,
    backendImageDefinition.context].every(Object.isFrozen));
  const other = reviewOf({ ...review.backend, harnessDigest: sha256("alternate reviewed harness") });
  const rebound = prepareBackendImage(other, inputs);
  assert.notEqual(rebound.toolingDigest, result.toolingDigest);
  assert.notEqual(rebound.preparationDigest, result.preparationDigest);
  assert.notEqual(prepareBackendImage({ ...review, baseImageDigest: `sha256:${sha256("other base")}` }, inputs).preparationDigest,
    result.preparationDigest);
});

test("missing, stale, duplicate, mis-cased and unexpected compile or regression paths are rejected", async () => {
  const { review, inputs } = await fixture();
  for (const key of ["compiler", "tests"] as const) {
    const [first, ...rest] = inputs[key];
    for (const paths of [rest, [...rest, "src/stale.ts"], [rest[0], ...rest], [first.toUpperCase(), ...rest],
      ["../escape.ts", ...rest], [...inputs[key], "src/extra.ts"], [...inputs[key], "src/new.test.ts"]]) {
      assert.throws(() => prepareBackendImage(review, { ...inputs, [key]: paths }));
    }
  }
});

test("the pinned v3 graph matches the required developer tools, native binary and disabled lifecycle hooks", async () => {
  const { inputs } = await fixture();
  const [lock, manifest] = inputs.files.map(file => JSON.parse(file.bytes.toString()));
  const { tools } = backendImageDefinition;
  assert.equal(lock.lockfileVersion, 3);
  const packages = lock.packages;
  assert.deepEqual(packages[""].dependencies, manifest.dependencies);
  assert.deepEqual(packages[""].devDependencies, manifest.devDependencies);
  for (const [name, version] of Object.entries({ typescript: tools.typescript, tsx: tools.tsx, "@types/node": tools.nodeTypes,
    esbuild: tools.esbuild })) {
    const entry = packages[`node_modules/${name}`];
    assert.equal(entry.dev, true);
    assert.equal(entry.version, version);
  }
  const binary = packages["node_modules/@esbuild/linux-x64"];
  assert.deepEqual([binary.cpu, binary.os, binary.optional], [["x64"], ["linux"], true]);
  assert.equal(`@esbuild/linux-x64@${binary.version}`, tools.native);
  assert.deepEqual(Object.keys(packages).filter(name => packages[name].hasInstallScript),
    ["node_modules/esbuild", "node_modules/fsevents"]);
  assert.deepEqual(packages["node_modules/fsevents"].os, ["darwin"]);
  assert.deepEqual(manifest.allowScripts, { [`esbuild@${tools.esbuild}`]: true });
});

for (const path of paths) {
  test(`an altered ${path} cannot pass even with fresh matching review metadata`, async () => {
    const { review, inputs } = await fixture();
    const original = inputs.files.find(file => file.path === path)!.bytes.toString();
    const content = JSON.parse(original);
    if (path === "package.json") content.scripts.preinstall = "untrusted";
    if (path === "package-lock.json") delete content.packages["node_modules/@esbuild/linux-x64"];
    if (path === "tsconfig.json") content.include = ["tools.ts"];
    for (const text of [JSON.stringify(content), original.replaceAll("\n", "\r\n")]) {
      const bytes = Buffer.from(text);
      const files = inputs.files.map(file => file.path === path ? { path, bytes } : file);
      assert.throws(() => prepareBackendImage(review, { ...inputs, files }));
      const trusted = review.backend.trusted.map(pin => pin.path === path ? { path, digest: sha256(bytes), size: bytes.length } : pin);
      const changed = reviewOf({ ...review.backend, trusted });
      assert.throws(() => prepareBackendImage(changed, { ...inputs, files }));
      assert.throws(() => prepareBackendImage(changed, inputs));
    }
  });
}

test("no missing, substituted, candidate-controlled or shared-memory build inputs", async () => {
  const { review, inputs } = await fixture();
  const [first, ...rest] = inputs.files;
  const shared = new Uint8Array(new SharedArrayBuffer(first.bytes.length));
  shared.set(first.bytes);
  for (const files of [rest, [...inputs.files, first], [rest[0], ...rest], [{ ...first, bytes: shared }, ...rest],
    ...[".npmrc", "../package.json", "Package-lock.json", "node_modules/tsx", repairTarget, "Dockerfile"].map(path =>
      [{ ...first, path }, ...rest])]) assert.throws(() => prepareBackendImage(review, { ...inputs, files }));
  for (const change of [{ command: "npm install" }, { imageId: mockImage.imageId }, { config: ".npmrc" },
    { install: [] }, { source: "candidate" }, { execute: () => assert.fail() }]) {
    assert.throws(() => prepareBackendImage(review, { ...inputs, ...change }));
  }
});

test("wrong policy, stale review, unsupported platform and substituted build or image identities fail closed", async () => {
  const { review, inputs } = await fixture();
  for (const change of [{ profile: "codeguardian-backend/v1" }, { profile: "synthetic-number-v1" },
    { suiteHash: dockerSuiteHash(mockImage) }, { policyDigest: sha256("another policy") },
    { preparationPolicy: "backend-image-preparation/v2" }, { platform: "linux/arm64" }, { platform: "windows/amd64" },
    { baseImageDigest: undefined }, { baseImageDigest: "node:latest" }, { baseImageDigest: `sha256:${"0".repeat(64)}` },
    { buildDefinitionDigest: sha256("substituted build") }, { imageId: mockImage.imageId }, { approved: true },
    { backend: { ...review.backend, harnessDigest: sha256("unreviewed harness") } }]) {
    assert.throws(() => prepareBackendImage({ ...review, ...change } as BackendImageReview, inputs));
  }
});

test("the synthetic-only image profile remains distinct and cannot consume a preparation receipt", async () => {
  const { review, inputs } = await fixture();
  const receipt = prepareBackendImage(review, inputs);
  assert.ok(validImage(mockImage));
  assert.equal(imageLabels(mockImage)["codeguardian.profile"], "synthetic-number-v1");
  assert.equal(dockerPolicy(mockImage).timeoutMs, 55_000);
  assert.equal(validImage({ ...receipt, imageId: mockImage.imageId }), false);
  assert.notEqual(receipt.suiteHash, dockerSuiteHash(mockImage));
});
