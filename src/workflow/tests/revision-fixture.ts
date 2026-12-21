import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { unifiedDiff } from "@future-agi/omega-core";
import { sha256 } from "../../agents/code-repair/index.js";
import { classify, makeTask } from "../../agents/task-planner/policy.js";
import { mapFinding } from "../../integrations/sonarqube/findings.js";
import { analysis, branch, branches, offline, organization, page, project } from "../../integrations/sonarqube/fixtures/analysis.js";
import type { TaskInput } from "../../types.js";
import type { RevisionApproval, RevisionHost, RevisionRequest } from "../index.js";
import { fixture } from "./fixtures.js";

export const runId = "reviewed-number";
export const before = "const count = parseInt('42', 10);\n";
export const after = "const count = Number.parseInt('42', 10);\n";
export const path = "src/number.ts";
export const patch = unifiedDiff(path, before, after) + "\n";
// Independently computed with git hash-object --stdin for the blob, two trees and commit.
export const target = { repository: "offline/reviewed-numbers", branch, baseCommit: "8ef32c6aa652077f962d70814bef7226b2e91858" };
const row = { key: "fixture-number", component: `${project}:${path}`, message: "Prefer Number.parseInt over parseInt.",
  rule: "typescript:S7773", severity: "MINOR", line: 1, creationDate: analysis.date };
export const finding = mapFinding(row, project, organization);
export const policy = { suiteHash: sha256("number-fixture-v1"), requireSonar: false };

// Require a system installation. Never fall back to PATH or a per-user Git.
async function systemGit() {
  const git = process.platform === "win32" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "/usr/bin/git";
  assert.equal(await realpath(git), git, "Refusing a redirected system Git path");
  const file = await lstat(git);
  assert.ok(file.isFile(), "Expected a regular Git executable");
  // Windows relies on the Program Files ACL; POSIX mode bits do not describe it.
  if (process.platform !== "win32") {
    const entries = [file, await lstat("/usr/bin"), await lstat("/usr"), await lstat("/")];
    assert.ok(entries.every(({ uid, mode }) => uid === 0 && (mode & 0o022) === 0), "Unsafe system Git permissions");
  }
  return git;
}

// Git owns the synthetic object IDs. The independently approved source digest remains SHA-256.
export async function gitObjectStore(t: TestContext, objectFormat: string) {
  assert.ok(objectFormat === "sha1" || objectFormat === "sha256");
  const git = await systemGit();
  const repo = await realpath(await mkdtemp(join(tmpdir(), "guardian-git-")));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const env = { PATH: dirname(git), HOME: repo, GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync(git, ["init", "--quiet", "--bare", "--template=", `--object-format=${objectFormat}`], { cwd: repo, env });
  const root = join(repo, "objects");
  async function store(kind: "blob" | "tree" | "commit", body: Buffer) {
    const id = execFileSync(git, ["--git-dir=.", "hash-object", "-w", "-t", kind, "--no-filters", "--stdin"],
      { cwd: repo, env, input: body, encoding: "utf8" }).trim();
    assert.match(id, objectFormat === "sha1" ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/);
    const file = join(root, id.slice(0, 2), id.slice(2));
    // Git writes read-only objects; tampering tests need writable copies in this disposable store.
    await chmod(file, 0o600);
    return { id, file };
  }
  return { root, store };
}

export async function objects(t: TestContext, source = before, mode = "100644", alias = false, objectFormat = "sha1") {
  const { root, store } = await gitObjectStore(t, objectFormat);
  const blob = await store("blob", Buffer.from(source));
  const entry = (prefix: string, id: string) => Buffer.concat([Buffer.from(`${prefix}\0`), Buffer.from(id, "hex")]);
  const leaf = entry(`${mode} number.ts`, blob.id);
  const directory = await store("tree", alias ? Buffer.concat([entry("100644 NUMBER.ts", blob.id), leaf]) : leaf);
  const tree = await store("tree", entry("40000 src", directory.id));
  const who = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const commit = await store("commit", Buffer.from(`tree ${tree.id}\nauthor ${who}\ncommitter ${who}\n\nOffline fixture\n`));
  return { root, blob, tree, directory, commit };
}

export function reviewedInput(traceId = "1".repeat(32), startedAt = analysis.date): TaskInput {
  const run = { workflowId: "codeguardian-night-shift", workflowRunId: runId, repository: target.repository,
    baseCommit: target.baseCommit, traceId, startedAt };
  const candidate = classify(finding.issue, finding.rule);
  if (typeof candidate === "string") throw new Error("Invalid fixture diagnostic.");
  return { run, task: makeTask(run, candidate) };
}

// Test operator's approved scope, NOT a mirror of the requested task or candidate.
export function approval(request: RevisionRequest): RevisionApproval {
  const input = reviewedInput(request.input.run.traceId, request.input.run.startedAt);
  const baseHash = sha256(before);
  const evidence = { run: input.run, verification: "verified" as const, revision: target.baseCommit, branch,
    analyzedAt: analysis.date, findings: [finding] };
  const grant = { challenge: request.challenge, approved: true as const, expiresAt: Date.now() + 60_000,
    input, evidence, baseHash, policy };
  const digest = sha256(JSON.stringify([runId, input.task.taskId, 0, target.baseCommit, baseHash, patch]));
  const candidate = { patchRef: `patch:sha256:${digest}`, changedFiles: [path],
    summary: "Qualified one global parseInt call as Number.parseInt." };
  return request.stage === "repair" ? { ...grant, stage: "repair" } : { ...grant, stage: "verify", candidate };
}

export function revisionOptions(root: string, objectRoot: string) {
  const history = { analyses: [{ ...analysis, revision: target.baseCommit }] };
  const { calls, transport } = offline(branches, history, page([row]), branches, history);
  const requests: RevisionRequest[] = [];
  const revisionHost: RevisionHost = {
    repository: target.repository, objectRoot, policy,
    tests: [file => file.path === path && file.hash === sha256(file.text) && [before, after].includes(file.text)],
    async approve(request) { requests.push(request); return approval(request); }
  };
  return { calls, requests, options: { mode: "offline" as const, root, transport, revisionHost } };
}

export async function reviewedFixture(t: TestContext) {
  const { root, read } = await fixture(t);
  const git = await objects(t);
  assert.equal(git.commit.id, target.baseCommit);
  return { read: () => read(runId), git, ...revisionOptions(await realpath(root), git.root) };
}
