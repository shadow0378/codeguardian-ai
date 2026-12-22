import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { bounded, deadline } from "../../../workflow/limits.js";
import { sha256 } from "../../code-repair/workspace.js";
import { validateSourceBinding } from "../shared/binding.js";
import { validateSourceManifest, type SourceEntry, type SourceFile } from "../shared/manifest.js";
import type { BaselineSourceView, MockHandoffHost } from "../sonar/handoff.js";
import { VerificationFailure, type VerificationInput } from "../workspace.js";
import { createBaselineAcquisition, reconstructStagingInputs, type BackendHost, type BaselineSourceHost } from "./backend.js";
import { backendImageDefinition, prepareBackendImage, type BackendImageReview } from "./backend-image.js";
import { backendSources } from "./backend-inventory.js";
import { backendLimits } from "./backend-profile.js";
import { compareDigests } from "./policy.js";

type Inputs = Awaited<ReturnType<typeof reconstructStagingInputs>>;
type Phase = "baseline" | "candidate";
const windows = process.platform === "win32";
const stat = (path: string) => fs.lstat(path, { bigint: true });

function reject(): never {
  throw new VerificationFailure("INVALID_BACKEND_STAGE", "Cannot establish the reviewed backend staging pair.");
}

async function temporaryParent({ runRoot, objectRoot }: Pick<Inputs, "runRoot" | "objectRoot">) {
  const configured = tmpdir();
  if (!isAbsolute(configured) || /^[/\\]{2}/.test(configured)) reject();
  const temp = await fs.realpath(configured);
  if (/^[/\\]{2}/.test(temp) || !(await stat(temp)).isDirectory()) reject();
  for (const root of [runRoot, objectRoot, process.cwd(), fileURLToPath(new URL("../../../../", import.meta.url))]) {
    const path = relative(await fs.realpath(root), temp);
    if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) reject();
  }
  return temp;
}

function sameObject(actual: BigIntStats, expected: BigIntStats) {
  return actual.dev === expected.dev && actual.ino === expected.ino && actual.ino !== 0n &&
    actual.birthtimeNs === expected.birthtimeNs && !actual.isSymbolicLink() &&
    (expected.isDirectory() ? actual.isDirectory() : actual.isFile());
}

// Only successful exclusive creates enter this ledger. Never recurse over a directory supplied by a caller
// or use directory discovery to choose what to unlink, open or export.
class OwnedTree {
  private readonly owned = new Map<string, BigIntStats>();
  private unconfirmed = false;
  private disposal?: Promise<boolean>;
  private root = "";

  constructor(private readonly guard: () => void) {}

  private async check(path: string) {
    const expected = this.owned.get(path);
    const actual = await stat(path);
    if (!expected || !sameObject(actual, expected) || await fs.realpath(path) !== path) reject();
    return actual;
  }

  private async directory(path: string) {
    this.unconfirmed = true;
    const entry = await stat(path);
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.ino === 0n || await fs.realpath(path) !== path) reject();
    this.owned.set(path, entry);
    this.unconfirmed = false;
    if (!windows && (entry.mode & 0o077n)) reject();
  }

  async materialize(parent: string, files: SourceFile[]) {
    this.guard();
    if (files.length > backendLimits.files) reject();
    this.root = await fs.mkdtemp(join(parent, "guardian-stage-"));
    await this.directory(this.root);
    let total = 0;
    for (const { path, bytes } of files) {
      this.guard();
      total += bytes.length;
      const parts = path.split("/");
      if (bytes.length > backendLimits.fileBytes || total > backendLimits.treeBytes || parts.length > backendLimits.depth ||
          parts.some(part => !/^[\w-][\w.-]*$/.test(part) || part.endsWith("."))) reject();
      const name = parts.pop()!;
      let dir = this.root;
      for (const part of parts) {
        const child = join(dir, part);
        if (!this.owned.has(child)) {
          await this.check(dir);
          await fs.mkdir(child, { mode: 0o700 });
          await this.directory(child);
        }
        dir = child;
      }
      await this.check(dir);
      const target = join(dir, name);
      const file = await fs.open(target, "wx", windows ? 0o600 : 0o400);
      this.unconfirmed = true;
      try {
        const entry = await file.stat({ bigint: true });
        if (!entry.isFile() || entry.nlink !== 1n || entry.ino === 0n) reject();
        this.owned.set(target, entry);
        this.unconfirmed = false;
        if (this.owned.size > backendLimits.entries) reject();
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
    }
    return this.root;
  }

  private async inventory() {
    const pending = new Set(this.owned.keys());
    pending.delete(this.root);
    for (const [dir, entry] of this.owned) {
      if (!entry.isDirectory()) continue;
      this.guard();
      await this.check(dir);
      for await (const item of await fs.opendir(dir)) {
        if (!pending.delete(join(dir, item.name))) reject();
      }
    }
    if (pending.size) reject();
  }

  async measure(pins: readonly SourceEntry[]) {
    await this.inventory();
    const files: SourceFile[] = [];
    const rows: SourceEntry[] = [];
    for (const { path, size, digest } of pins) {
      this.guard();
      const target = join(this.root, path);
      const entry = await this.check(target);
      if (!entry.isFile() || entry.nlink !== 1n || entry.size !== BigInt(size) || (!windows && (entry.mode & 0o377n))) reject();
      const file = await fs.open(target, windows ? "r" : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const checkOpened = async () => {
          const current = await file.stat({ bigint: true });
          if (!sameObject(current, entry) || current.nlink !== 1n || current.size !== entry.size) reject();
        };
        await checkOpened();
        const buffer = Buffer.alloc(size + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        await checkOpened();
        const bytes = buffer.subarray(0, length);
        const measured = sha256(bytes);
        if (length !== size || measured !== digest || (await this.check(target)).nlink !== 1n) reject();
        rows.push({ path, size: length, digest: measured });
        files.push({ path, bytes });
      } finally {
        await file.close();
      }
    }
    return { files, digest: backendTreeDigest(rows) };
  }

  dispose() {
    return this.disposal ??= this.remove();
  }

  private async remove() {
    // Independent of the grant and cancellation. One bounded pass; never retry on a replacement.
    const end = performance.now() + backendLimits.preparationMs;
    let clean = !this.unconfirmed;
    for (const [path, entry] of [...this.owned].reverse()) {
      if (performance.now() >= end) return false;
      try {
        if (path !== this.root) await this.check(dirname(path));
        await this.check(path);
        if (entry.isDirectory()) await fs.rmdir(path);
        else await fs.unlink(path);
      } catch (error) {
        if (entry.isDirectory() || (error as NodeJS.ErrnoException)?.code !== "ENOENT") clean = false;
      }
    }
    return clean;
  }
}

function invalidBaseline() {
  return new VerificationFailure("INVALID_BASELINE_SOURCE", "Cannot confirm immutable baseline source.");
}

/** One project-owned grant, one shared-only tree, at most one visit. No scanner or execution authority. */
export function createBaselineProvider(host: BaselineSourceHost): MockHandoffHost["withBaseline"] {
  const acquire = createBaselineAcquisition(host);
  // A concurrent call or an earlier failed cleanup must never receive a disposal acknowledgement.
  let outstanding = false;
  return async (identity, visit, signal) => {
    if (outstanding) throw new VerificationFailure("BACKEND_CLEANUP_UNCONFIRMED", "Cannot confirm backend staging cleanup.");
    const budget = deadline(backendLimits.preparationMs, signal);
    outstanding = true;
    let lease: ReturnType<typeof deadline> | undefined;
    let owned: OwnedTree | undefined;
    let confirm: (() => void) | undefined;

    async function stage() {
      const inputs = await acquire(identity, budget.signal);
      if (!inputs) return;
      const { baseline, guard, expiresAt } = inputs;
      lease = deadline(Math.max(0, expiresAt - Date.now()), budget.signal);
      const revoke = new AbortController();
      const active = AbortSignal.any([lease.signal, revoke.signal]);
      let reading: AbortSignal | undefined;
      let drained: Promise<void> | undefined;
      let failed = false;
      const tree = new OwnedTree(() => {
        guard();
        reading?.throwIfAborted();
      });
      owned = tree;
      await tree.materialize(await temporaryParent(inputs), inputs.sources);

      async function measure() {
        const { files } = await tree.measure(baseline.files);
        validateSourceManifest(backendSources, files, baseline);
        guard();
        return files;
      }

      const readAll: BaselineSourceView["readAll"] = signal => {
        if (reading || failed || active.aborted || signal.aborted) return Promise.reject(invalidBaseline());
        const read = reading = AbortSignal.any([active, signal]);
        const result = measure().then(files => {
          read.throwIfAborted();
          return Object.freeze(files.map(({ path, bytes }) => Object.freeze({
            kind: "file", links: 1, path, bytes: new Uint8Array(bytes)
          } as const)));
        }).catch(() => {
          failed = true;
          throw invalidBaseline();
        }).finally(() => { reading = undefined; });
        // A bounded caller may stop awaiting a read. Never race the open handle against disposal.
        drained = result.then(() => {}, () => {});
        return result;
      };

      await measure();
      try {
        await bounded(active, () => {
          confirm = guard;
          return visit(Object.freeze({ identity: inputs.identity, readAll }), active);
        });
      } finally {
        revoke.abort();
        await drained;
      }
      // Not the consumer's second read: this independent check can still veto a buffered result.
      await measure();
      if (failed) throw invalidBaseline();
    }

    let operationFailure: VerificationFailure | undefined;
    try {
      await stage();
    } catch {
      // No visit is a clean refusal. The observer rechecks cancellation after disposal.
      if (confirm && !signal.aborted) operationFailure = invalidBaseline();
    } finally {
      lease?.close();
      budget.close();
    }
    // Cleanup takes precedence. Retain only the sanitized operation failure, never private details.
    if (owned && !await owned.dispose().catch(() => false)) {
      const failure = new VerificationFailure("BACKEND_CLEANUP_UNCONFIRMED", "Cannot confirm backend staging cleanup.");
      if (operationFailure) failure.cause = operationFailure;
      throw failure;
    }
    outstanding = false;
    if (operationFailure) throw operationFailure;
    if (!signal.aborted) confirm?.();
    return "disposed";
  };
}

const byPath = (a: { path: string }, b: { path: string }) => compareDigests(a.path, b.path);

/** Shared encoding for independently measured rows and expected pins in canonical path order. */
export function backendTreeDigest(rows: readonly SourceEntry[]) {
  return sha256(JSON.stringify(["backend-stage-tree/v1", rows]));
}

async function measurePhase(tree: OwnedTree, phase: Phase, { pair, image, preparation }: Inputs) {
  const pins = [...pair[phase].files, ...pair.plan.inputs].sort(byPath);
  const { files, digest } = await tree.measure(pins);
  const paths = files.map(file => file.path);
  const measured = prepareBackendImage(image, {
    compiler: paths.filter(path => path.endsWith(".ts") && !path.startsWith("docker/")),
    tests: paths.filter(path => path.startsWith("src/") && path.endsWith(".test.ts")),
    files: files.filter(file => Object.hasOwn(backendImageDefinition.context, file.path))
  });
  if (!isDeepStrictEqual(measured, preparation)) reject();
  const shared = files.filter(file => backendSources.includes(file.path));
  const manifest = validateSourceManifest(backendSources, shared, pair[phase]);
  return { shared, identity: Object.freeze({ digest, manifestDigest: manifest.digest, files: files.length }) };
}

async function measurePair(baseline: OwnedTree, candidate: OwnedTree, inputs: Inputs) {
  const before = await measurePhase(baseline, "baseline", inputs);
  const after = await measurePhase(candidate, "candidate", inputs);
  const binding = validateSourceBinding(inputs.attempt, backendSources, before.shared, after.shared, inputs.pair.binding);
  inputs.guard();
  return Object.freeze({ kind: "offline-backend-staging/v1", baseline: before.identity, candidate: after.identity,
    binding, revisionBinding: inputs.pair.revisionBinding, preparationDigest: inputs.preparation.preparationDigest,
    readOnlyRequired: true, verified: false, executionAuthorized: false, repairAuthorized: false } as const);
}

/** Only the trusted host sees these ephemeral locations. Discard revokes the scope without issuing a receipt. */
export interface BackendStage {
  readonly baseline: string;
  readonly candidate: string;
  discard(): Promise<void>;
}

/** No checkout, input paths, file provider, executor or caller-supplied receipt. The host owns the entire lifetime. */
export async function withBackendStaging(host: BackendHost, request: VerificationInput, review: BackendImageReview,
                                         inspect: (stage: BackendStage, signal: AbortSignal) => Promise<void>, signal?: AbortSignal) {
  const budget = deadline(backendLimits.preparationMs, signal);
  let lease: ReturnType<typeof deadline> | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const inputs = await reconstructStagingInputs(host, request, review, budget.signal);
    lease = deadline(Math.max(0, inputs.expiresAt - Date.now()), budget.signal);
    const active = lease.signal;
    const baseline = new OwnedTree(inputs.guard);
    const candidate = new OwnedTree(inputs.guard);
    let discarded = false;
    cleanup = async () => {
      discarded = true;
      const clean = await Promise.all([baseline.dispose(), candidate.dispose()]);
      if (!clean.every(Boolean)) {
        throw new VerificationFailure("BACKEND_CLEANUP_UNCONFIRMED", "Cannot confirm backend staging cleanup.");
      }
    };
    const parent = await temporaryParent(inputs);
    const files = (phase: Phase) => [...inputs.pair.sources(phase), ...inputs.trusted].sort(byPath);
    const stage = Object.freeze({ baseline: await baseline.materialize(parent, files("baseline")),
      candidate: await candidate.materialize(parent, files("candidate")), discard: cleanup });
    await measurePair(baseline, candidate, inputs);
    await bounded(active, () => inspect(stage, active));
    if (discarded) reject();
    const receipt = await measurePair(baseline, candidate, inputs);
    if (discarded) reject();
    return receipt;
  } catch {
    // Never include native errors, input bytes, callback exceptions or private locations.
    reject();
  } finally {
    lease?.close();
    budget.close();
    await cleanup?.();
  }
}
