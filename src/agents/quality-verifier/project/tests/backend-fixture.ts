import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { deflateSync } from "node:zlib";
import { authorizeRevision, scanBinding, type RevisionHost } from "../../../../workflow/authorization.js";
import { finding, gitObjectStore, reviewedInput, target } from "../../../../workflow/tests/revision-fixture.js";
import { PatchStore } from "../../../code-repair/patch.js";
import { sha256 } from "../../../code-repair/workspace.js";
import { classify, makeTask } from "../../../task-planner/policy.js";
import { createSourceManifest, type SourceFile } from "../../shared/manifest.js";
import type { BackendHost, BaselineSourceHost } from "../backend.js";
import { backendSources, backendTests, definitions, dependencies, repairTarget } from "../backend-inventory.js";
import { backendRepository, prepareBackend, type BackendReview } from "../backend-profile.js";
import { compareDigests as comparePaths } from "../policy.js";

export const original = "const digits = 'café42';\r\nexport const n = parseInt(digits[4], 10);\r\n";
export const edited = "const digits = 'café42';\r\nexport const n = Number.parseInt(digits[4], 10);\r\n";
export const peer = "src/types.ts";
const trusted = [...definitions, ...dependencies].sort(comparePaths);

export function sources(text = original) {
  return backendSources.map(path => ({ path, bytes: Buffer.from(path === repairTarget ? text :
    path === peer ? "\ufeffexport const value = 'é';\r\n" : "export {};\n") }));
}

const compiler = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: ["node"],
  target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" },
  include: ["quickstart.ts", "tools.ts", "skills.ts", "scripts/**/*.ts", "src/**/*.ts"] });

function support(tsconfig = compiler) {
  const files = new Map([["tsconfig.json", tsconfig], ["package.json", '{"name":"codeguardian-ai","type":"module"}'],
    ["package-lock.json", '{"name":"codeguardian-ai","lockfileVersion":3}'], ["omega.agent.json", "{}"]]);
  return trusted.map(path => ({ path, bytes: Buffer.from(files.get(path) ??
    (backendTests.includes(path) ? "// Reviewed regression test.\n" : "// Reviewed support input.\n")) }));
}

export function reviewFor(baseCommit: string, text = original, tsconfig = compiler): BackendReview {
  return { repository: backendRepository, baseCommit, baseline: createSourceManifest(backendSources, sources(text)),
    trusted: support(tsconfig).map(({ path, bytes }) => ({ path, size: bytes.length, digest: sha256(bytes) })),
    cases: backendTests.map(path => ({ path, ids: [sha256(`${path}:case-1`)] })),
    harnessDigest: sha256("fixture definitions only"), timeoutMs: 10_000 };
}

type Entry = SourceFile & { mode?: string; missingBlobId?: string };
interface Options {
  algorithm?: "sha1" | "sha256";
  tsconfig?: string;
  imageContext?: readonly SourceFile[];
  harness?: Pick<BackendReview, "cases" | "harnessDigest">;
  baselineDigest?: string;
  tree?: (entries: Entry[]) => void;
  before?: string;
  after?: string;
  line?: number;
  retry?: number;
}

// Write SHA-256 loose objects directly so even intentionally malformed trees reach the reader.
// Only the legacy compatibility case needs Git's isolated SHA-1 object store.
async function objects(t: TestContext, entries: Entry[], algorithm: Options["algorithm"] = "sha256") {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "guardian-backend-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const legacy = algorithm === "sha1" ? await gitObjectStore(t, algorithm) : undefined;
  const root = legacy?.root ?? join(temp, "objects");
  const runRoot = join(temp, "runs");
  await mkdir(runRoot);
  const blobs = new Map<string, string>();
  const stored = new Map<string, { id: string; file: string }>();
  async function writeSha256(id: string, bytes: Buffer) {
    const file = join(root, id.slice(0, 2), id.slice(2));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, deflateSync(bytes), { flag: "wx" });
    return { id, file };
  }
  async function store(kind: "blob" | "tree" | "commit", body: Uint8Array) {
    const bytes = Buffer.concat([Buffer.from(`${kind} ${body.length}\0`), body]);
    const digest = sha256(bytes);
    const cached = stored.get(digest);
    if (cached) return cached;
    const object = legacy ? await legacy.store(kind, Buffer.from(body)) : await writeSha256(digest, bytes);
    stored.set(digest, object);
    return object;
  }
  async function tree(prefix: string): Promise<string> {
    const directories = new Set<string>();
    const rows: { key: string; bytes: Buffer }[] = [];
    function add(mode: string, name: string, id: string) {
      rows.push({ key: mode === "40000" ? `${name}/` : name,
        bytes: Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]) });
    }
    for (const { path, bytes, mode, missingBlobId } of entries) {
      if (!path.startsWith(prefix)) continue;
      const name = path.slice(prefix.length);
      if (name.includes("/")) directories.add(name.split("/")[0]);
      else if (missingBlobId) add(mode ?? "100644", name, missingBlobId);
      else {
        const blob = await store("blob", bytes);
        blobs.set(path, blob.file);
        add(mode ?? "100644", name, blob.id);
      }
    }
    for (const dir of directories) add("40000", dir, await tree(`${prefix}${dir}/`));
    rows.sort((a, b) => comparePaths(a.key, b.key));
    return (await store("tree", Buffer.concat(rows.map(row => row.bytes)))).id;
  }
  const who = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const commit = await store("commit", Buffer.from(`tree ${await tree("")}\nauthor ${who}\ncommitter ${who}\n\nFixture\n`));
  return { root, runRoot, blobs, commit };
}

async function backendObjects(t: TestContext, options: Options) {
  const pinned = support(options.tsconfig).map(file => options.imageContext?.find(row => row.path === file.path) ?? file);
  const entries: Entry[] = [...sources(options.before), ...pinned];
  options.tree?.(entries);
  return { git: await objects(t, entries, options.algorithm), pinned };
}

// Independent synthetic project owner. No TaskInput, patch, candidate, pair or verification grant.
export async function baselineFixture(t: TestContext, options: Pick<Options, "algorithm" | "tree" | "before"> = {}) {
  const manifest = createSourceManifest(backendSources, sources(options.before));
  const { git } = await backendObjects(t, options);
  function owner(requestDigest: string): BaselineSourceHost {
    return { repository: backendRepository, runRoot: git.runRoot, objectRoot: git.root,
      async approve(challenge) {
        return { purpose: "observe-baseline-source-once/v1", approved: true, challenge, expiresAt: Date.now() + 60_000,
          repository: backendRepository, baseCommit: git.commit.id, manifest, requestDigest };
      }
    };
  }
  return { git, manifest, owner };
}

export async function backendFixture(t: TestContext, options: Options = {}) {
  const { before = original, after = edited, line = 2, retry = 0 } = options;
  const { git, pinned } = await backendObjects(t, options);
  const base = reviewFor(git.commit.id, before, options.tsconfig);
  const review = { ...base, ...options.harness, baseline: { ...base.baseline, digest: options.baselineDigest ?? base.baseline.digest },
    trusted: pinned.map(({ path, bytes }) => ({ path, size: bytes.length, digest: sha256(bytes) })) };
  const policy = { suiteHash: prepareBackend(review).suiteHash, requireSonar: true };
  const run = { ...reviewedInput().run, repository: backendRepository, baseCommit: git.commit.id };
  const row = { ...finding, issue: { ...finding.issue, filePath: repairTarget, line } };
  const planned = classify(row.issue, row.rule);
  if (typeof planned === "string") throw new Error("Invalid fixture.");
  const task = { ...makeTask(run, planned), retryCount: retry, status: retry ? "retrying" as const : "pending" as const };
  const input = { run, task };
  const evidence = { run, verification: "verified" as const, revision: git.commit.id, branch: target.branch,
    analyzedAt: run.startedAt, findings: [row] };
  const scanHash = scanBinding(input, evidence);
  assert.ok(scanHash);
  const store = new PatchStore();
  const change = store.publish(input, before, after, "Synthetic qualification", false, () => {});
  const baseHash = sha256(before);
  const revision: RevisionHost = {
    repository: backendRepository, objectRoot: git.root, policy,
    tests: [() => assert.fail("D2 cannot execute a test")],
    async approve(request) {
      if (!isDeepStrictEqual(request.input, input) ||
          (request.stage === "verify" && !isDeepStrictEqual(request.candidate, change))) return;
      return { ...request, approved: true, expiresAt: Date.now() + 60_000, baseHash, evidence, policy };
    }
  };
  const grant = await authorizeRevision(revision, input, target.branch, scanHash, undefined, new AbortController().signal);
  assert.ok(grant);
  const host: BackendHost = { revision, runRoot: git.runRoot, scanHash, branch: target.branch, review,
    resolvePatch: store.resolve, artifact: { filePath: repairTarget, baseHash, requireSonar: true,
      taskId: task.taskId, retryCount: retry, patchRef: change.patchRef, bindingHash: grant.bindingHash } };
  return { host, input: structuredClone({ ...input, change }), git, patch: store.resolve(change.patchRef)! };
}
