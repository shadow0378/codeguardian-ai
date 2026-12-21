import assert from "node:assert/strict";
import { appendFile, link, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { sha256 } from "../../agents/code-repair/index.js";
import { readRevisionObject, revisionRoot, revisionWorkspace } from "../revision.js";
import { before, objects, path, reviewedInput } from "./revision-fixture.js";

const signal = new AbortController().signal;
function workspace(git: Awaited<ReturnType<typeof objects>>, source = before, filePath = path) {
  const { run, task } = reviewedInput();
  return revisionWorkspace(git.root, { run: { ...run, baseCommit: git.commit.id },
    task: { ...task, issue: { ...task.issue, filePath } } }, sha256(source), () => true);
}

for (const algorithm of ["sha1", "sha256"]) {
  test(`immutable ${algorithm} commit → trees → blob; returned bytes do not alias the baseline`, async t => {
    const git = await objects(t, before, "100644", false, algorithm);
    const original = await readFile(git.blob.file);
    const snapshot = workspace(git);
    const copy = await snapshot.read(signal);
    assert.deepEqual(copy, Buffer.from(before));
    copy.fill(0);
    assert.deepEqual(await snapshot.read(signal), Buffer.from(before));
    assert.deepEqual(await readFile(git.blob.file), original);
  });
}

test("a matching Git object ID cannot substitute for the requested object kind", async t => {
  const { root, tree, blob } = await objects(t);
  await assert.rejects(readRevisionObject(root, tree.id, "blob", signal), { code: "UNSAFE_WORKSPACE" });
  await assert.rejects(readRevisionObject(root, blob.id, "tree", signal), { code: "UNSAFE_WORKSPACE" });
});

test("a correctly hashed commit still requires one full-width root tree and a header boundary", async t => {
  const { root, tree, commit } = await objects(t, before, "100644", false, "sha256");
  const text = (await readRevisionObject(root, commit.id, "commit", signal)).toString("utf8");
  for (const malformed of [`tree ${tree.id}\n${text}`, text.replace(tree.id, tree.id.slice(0, 40)), text.replace("\n\n", "\n")]) {
    // Write directly so Git cannot reject the malformed header before the reader sees it.
    const body = Buffer.from(malformed);
    const raw = Buffer.concat([Buffer.from(`commit ${body.length}\0`), body]);
    const id = sha256(raw);
    const dir = join(root, id.slice(0, 2));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, id.slice(2)), deflateSync(raw), { flag: "wx" });
    assert.deepEqual(await readRevisionObject(root, id, "commit", signal), body);
    await assert.rejects(revisionRoot(root, id, signal), { code: "UNSAFE_WORKSPACE" });
  }
});

test("an approved digest cannot substitute for Git membership, and vice versa", async t => {
  const git = await objects(t);
  await assert.rejects(workspace(git, "different").read(signal), { code: "STALE_SOURCE" });
  const wrong = { ...git, commit: { ...git.commit, id: git.commit.id.slice(0, 7) } };
  await assert.rejects(workspace(wrong).read(signal), { code: "UNSAFE_WORKSPACE" });
  const other = await objects(t, "const count = 2;\n");
  await writeFile(git.blob.file, await readFile(other.blob.file));
  await assert.rejects(workspace(git, "const count = 2;\n").read(signal), { code: "UNSAFE_WORKSPACE" });
});

test("each read revalidates objects, including the parent tree and complete compressed stream", async t => {
  const git = await objects(t);
  const snapshot = workspace(git);
  await snapshot.read(signal);
  await appendFile(git.blob.file, "unexpected");
  await assert.rejects(snapshot.read(signal), { code: "UNSAFE_WORKSPACE" });
  await writeFile(git.tree.file, await readFile(git.directory.file));
  await assert.rejects(snapshot.read(signal), { code: "UNSAFE_WORKSPACE" });
});

test("reject protected paths, traversal, alternate casing and files outside the authorized tree", async t => {
  const git = await objects(t);
  for (const [file, code] of [["src/auth.ts", "PROTECTED_PATH"], ["src/.env", "PROTECTED_PATH"],
    ["../number.ts", "INVALID_PATH"], ["src/Number.ts", "UNSAFE_WORKSPACE"], ["other.ts", "UNSAFE_WORKSPACE"]]) {
    await assert.rejects(workspace(git, before, file).read(signal), { code });
  }
});

test("reject symbolic Git entries, submodules, executable files and case collisions", async t => {
  for (const mode of ["120000", "160000", "100755"]) {
    await assert.rejects(workspace(await objects(t, before, mode)).read(signal), { code: "UNSAFE_WORKSPACE" });
  }
  await assert.rejects(workspace(await objects(t, before, "100644", true)).read(signal), { code: "UNSAFE_WORKSPACE" });
});

test("reject sensitive, binary and oversized blobs even with matching SHA-256", async t => {
  for (const [text, code] of [["token=fake-only\n", "SENSITIVE_SOURCE"], ["a\0b", "BINARY_FILE"],
    ["x".repeat(128 * 1024 + 1), "FILE_TOO_LARGE"]]) {
    await assert.rejects(workspace(await objects(t, text), text).read(signal), { code });
  }
});

test("an object with a hard-link alias cannot be used", async t => {
  const git = await objects(t);
  try {
    await link(git.blob.file, `${git.blob.file}.alias`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("Host denied object hard-link creation");
    throw error;
  }
  await assert.rejects(workspace(git).read(signal), { code: "UNSAFE_WORKSPACE" });
});

test("a symlink or junction in an object path is unsafe", async t => {
  const git = await objects(t);
  const dir = dirname(git.blob.file);
  await rename(dir, `${dir}-original`);
  try {
    await symlink(`${dir}-original`, dir, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("Host denied object directory link creation");
    throw error;
  }
  await assert.rejects(workspace(git).read(signal), { code: "UNSAFE_WORKSPACE" });
});
