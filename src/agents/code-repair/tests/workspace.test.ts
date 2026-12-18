import assert from "node:assert/strict";
import { access, link, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { createCodeRepairAgent, type CodeRepairOutput } from "../index.js";
import { checkEntry } from "../workspace.js";
import { sample, snapshot, taskInput, withSample } from "./fixtures.js";

function expectFailure({ outcome }: CodeRepairOutput, code: string) {
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error.code, code);
  assert.equal(outcome.error.retryable, false);
}

for (const [code, paths] of Object.entries({
  INVALID_PATH: ["../doc.md", "a/../doc.md", "/tmp/doc.md", "C:/doc.md", "C:doc.md", "a\\b.md", "\\\\host\\file.md",
    "docs//guide.md", "file:stream.md", "docs./x.md", "NUL.md", "GIT~1/config.md", "a/%2e%2e/file.md"],
  PROTECTED_PATH: [".env", "config/.ENV.local", ".Git/config", ".github/workflows/build.yml", ".gitlab-ci.yml",
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "Cargo.lock", "node_modules/a.ts", "private.pem",
    "keys/test.key", "Credentials.json", "secrets.md", "api-key.txt", "azure-pipelines.yml", "Jenkinsfile", "ci/build.ts"],
  UNSUPPORTED_FILE: ["package.json", "app.js", "photo.png", "lib.d.ts"]
})) {
  test(`${code}: forbidden names never reach the workspace reader`, async () => {
    let reads = 0;
    for (const path of paths) {
      const input = taskInput(path);
      const repair = createCodeRepairAgent({ workspace: { ...snapshot(input), async read() {
        reads++;
        return Buffer.from(sample);
      } } });
      expectFailure(await repair(input), code);
    }
    assert.equal(reads, 0);
  });
}

test("a task cannot grant itself another path, base, objective or run", async () => {
  const input = taskInput();
  const { run, task } = input;
  const repair = createCodeRepairAgent({ workspace: snapshot(input) });
  for (const request of [
    { run, task: { ...task, issue: { ...task.issue, filePath: "other.md" } } },
    { run: { ...run, baseCommit: "different" }, task },
    { run: { ...run, repository: "C:/other" }, task },
    { run, task: { ...task, objective: "Trim trailing whitespace" } },
    { run: { ...run, workflowRunId: "other" }, task },
    { run, task: { ...task, status: "waiting" as const } }
  ]) expectFailure(await repair(request), "UNAUTHORISED_TASK");
});

test("normal and preview candidates are isolated; human edits invalidate reuse; fixture cleans up", async () => {
  const cwd = process.cwd();
  let directory = "";
  await withSample(async ({ root, file, workspace, input }) => {
    directory = root;
    const repair = createCodeRepairAgent({ workspace });
    const preview = createCodeRepairAgent({ workspace, dryRun: true });
    const candidate = (await repair(input)).outcome;
    const draft = (await preview(input)).outcome;
    assert.equal(candidate.status, "succeeded");
    assert.equal(draft.status, "succeeded");
    assert.match(draft.change.patchRef, /^preview:sha256:/);
    assert.match(draft.change.summary, /Dry-run/);
    assert.equal(preview.resolvePatch(draft.change.patchRef), repair.resolvePatch(candidate.change.patchRef));
    assert.equal(repair.resolvePatch(draft.change.patchRef), undefined);
    assert.equal(preview.resolvePatch(candidate.change.patchRef), undefined);
    assert.equal(await readFile(file, "utf8"), sample);
    await writeFile(file, "Human edit\n");
    expectFailure(await repair(input), "STALE_SOURCE");
    assert.equal(await readFile(file, "utf8"), "Human edit\n");
    assert.ok(repair.resolvePatch(candidate.change.patchRef));
  });
  assert.equal(process.cwd(), cwd);
  await assert.rejects(access(directory), { code: "ENOENT" });
});

test("rejects junction, symlink and hard-link metadata even on restricted hosts", () => {
  const linked = { isSymbolicLink: () => true, nlink: 1 };
  const multiple = { isSymbolicLink: () => false, nlink: 2 };
  assert.throws(() => checkEntry(linked, false), { code: "UNSAFE_WORKSPACE" });
  assert.throws(() => checkEntry(linked, true), { code: "UNSAFE_WORKSPACE" });
  assert.throws(() => checkEntry(multiple, true), { code: "UNSAFE_WORKSPACE" });
});

test("missing files fail closed", () => withSample(async ({ file, workspace, input }) => {
  await unlink(file);
  expectFailure(await createCodeRepairAgent({ workspace })(input), "FILE_NOT_FOUND");
}));

test("a hard-linked file cannot be targeted", t => withSample(async ({ file, workspace, input }) => {
  try {
    await link(file, `${file}.alias`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("Host denied hard-link creation");
    throw error;
  }
  expectFailure(await createCodeRepairAgent({ workspace })(input), "UNSAFE_WORKSPACE");
}));

test("a directory symlink or Windows junction cannot redirect a read", t => withSample(async ({ file, root, workspace, input }) => {
  const moved = join(root, "other");
  await rename(dirname(file), moved);
  try {
    await symlink(moved, dirname(file), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("Host denied link creation");
    throw error;
  }
  expectFailure(await createCodeRepairAgent({ workspace })(input), "UNSAFE_WORKSPACE");
}));

test("a grant cannot be promoted from waiting by the caller", async () => {
  const input = taskInput();
  const workspace = snapshot({ ...input, task: { ...input.task, status: "waiting" } });
  expectFailure(await createCodeRepairAgent({ workspace })(input), "UNAUTHORISED_TASK");
});

test("refuses credential-like diff context even in ordinary documentation", async () => {
  const input = taskInput();
  const workspace = snapshot(input, "token=sample-placeholder\n" + sample);
  const result = await createCodeRepairAgent({ workspace })(input);
  expectFailure(result, "SENSITIVE_SOURCE");
  assert.doesNotMatch(JSON.stringify(result), /sample-placeholder/);
});

test("rejects binary, malformed UTF-8, oversized sources and missing trust evidence", async () => {
  const input = taskInput();
  for (const bytes of [Buffer.from([0, 1]), Buffer.from([0xff])]) {
    expectFailure(await createCodeRepairAgent({ workspace: snapshot(input, bytes) })(input), "BINARY_FILE");
  }
  expectFailure(await createCodeRepairAgent({ workspace: snapshot(input, "x".repeat(131073)) })(input), "FILE_TOO_LARGE");
  expectFailure(await createCodeRepairAgent({ workspace: { ...snapshot(input), baseHash: "" } })(input), "UNSAFE_WORKSPACE");
});
