import { isDeepStrictEqual } from "node:util";
import { bounded } from "../../../workflow/limits.js";
import { backendSources } from "../project/backend-inventory.js";
import { validateSourceManifest, type SourceFile, type SourceManifest } from "../shared/manifest.js";
import type { BaselineRequest, BaselineResult, MockBaselineHost, MockBaselineStage } from "./baseline.js";
import { fields } from "./binding.js";
import { stagedFiles, type ScannerExit, type ScannerInvocation, type ScannerStage } from "./controlled.js";

type Identity = Pick<BaselineRequest, "repository" | "baseCommit" | "manifestDigest" | "requestDigest"> & {
  readonly kind: "immutable-git-baseline/v1";
};
type Entries = ReturnType<ScannerStage["readAll"]>;

/** Project-owned capability, not a BackendStage directory or a serialized staging receipt. */
export interface BaselineSourceView {
  readonly identity: Identity;
  readAll(signal: AbortSignal): Promise<Entries>;
}

export interface MockHandoffHost extends Pick<MockBaselineHost, "pins" | "transport"> {
  readonly mode: "simulated-baseline-handoff/v1";
  // Owner bounds acquisition and cleanup, even on partial initialization. Zero visits means refused.
  withBaseline(identity: Identity, visit: (view: BaselineSourceView, lease: AbortSignal) => Promise<void>,
               signal: AbortSignal): Promise<"disposed">;
  readonly scanner: {
    readonly scannerDigest: string;
    simulate(spec: ScannerInvocation, input: Readonly<{ operationDigest: string; inputDigest: string }>,
             read: ScannerStage["readAll"], signal: AbortSignal): Promise<ScannerExit>;
  };
}

/** One temporary copy for the scanner. The project view and its lifetime never escape to the scanner. */
function scannerStage(host: MockHandoffHost, request: BaselineRequest, entries: SourceFile[]): MockBaselineStage {
  const files = Object.freeze(entries.map(({ path, bytes }) => Object.freeze({
    kind: "file", links: 1, path, bytes: new Uint8Array(bytes)
  } as const)));
  let disposed = false;
  const readAll = () => {
    if (disposed) throw new Error("Baseline source expired");
    return files;
  };
  return {
    provenance: { kind: request.provenance, repository: request.repository, baseCommit: request.baseCommit },
    get scannerDigest() { return host.scanner.scannerDigest; },
    readAll,
    simulate(spec, signal) {
      const correlation = Object.freeze({ operationDigest: request.operationDigest, inputDigest: request.digest });
      return host.scanner.simulate(spec, correlation, () => {
        signal.throwIfAborted();
        return readAll();
      }, signal);
    },
    dispose() {
      if (!disposed) {
        disposed = true;
        for (const file of files) file.bytes.fill(0);
      }
      return "disposed";
    }
  };
}

export function matchesHandoff(host: MockHandoffHost, request: BaselineRequest, expected: SourceManifest) {
  return expected.files.length === backendSources.length && expected.digest === request.manifestDigest &&
    isDeepStrictEqual(expected.files.map(file => file.path), backendSources) &&
    host.scanner.scannerDigest === request.destination.scannerDigest;
}

/** Run only inside the observer's approved, claimed operation. Never race owner cleanup against cancellation. */
export async function withBaselineSource(host: MockHandoffHost, request: BaselineRequest, expected: SourceManifest,
  signal: AbortSignal, inspect: (stage: MockBaselineStage, active: AbortSignal) => Promise<BaselineResult>) {
  if (!matchesHandoff(host, request, expected)) return "source-rejected";
  const identity = Object.freeze({ kind: "immutable-git-baseline/v1", repository: request.repository,
    baseCommit: request.baseCommit, manifestDigest: request.manifestDigest, requestDigest: request.requestDigest } as const);
  const lifetime = new AbortController();
  let visited = false;
  let duplicate = false;
  let result: BaselineResult | undefined;
  let pending: Promise<void> | undefined;

  async function consume(view: BaselineSourceView, lease: AbortSignal) {
    const active = AbortSignal.any([signal, lease, lifetime.signal]);
    async function measure() {
      const entries = await bounded(active, () => view.readAll(active));
      if (!isDeepStrictEqual(view.identity, identity) || !Array.isArray(entries) ||
          Object.getPrototypeOf(entries) !== Array.prototype || entries.length !== backendSources.length ||
          Reflect.ownKeys(entries).length !== entries.length + 1) throw new Error("Invalid baseline view");
      for (let i = 0; i < entries.length; i++) {
        const row = Object.getOwnPropertyDescriptor(entries, i);
        if (!row?.enumerable || !("value" in row)) throw new Error("Invalid baseline entry");
      }
      const files = stagedFiles({ readAll: () => entries }, backendSources.length);
      const manifest = validateSourceManifest(backendSources, files, expected);
      if (manifest.digest !== request.manifestDigest) throw new Error("Baseline manifest changed");
      return files;
    }
    try {
      if (!fields(view, "identity", "readAll") || !isDeepStrictEqual(view.identity, identity)) return;
      const entries = await measure();
      const stage = scannerStage(host, request, entries);
      try {
        result = await inspect(stage, active);
      } finally {
        stage.dispose();
        await measure(); // Also catch owner-side changes during polling and capture.
      }
    } catch {
      // Never expose owner errors or retain an observation after a rejected final read.
      result = undefined;
    }
  }

  function visit(view: BaselineSourceView, lease: AbortSignal) {
    if (visited || lifetime.signal.aborted) {
      duplicate = true;
      lifetime.abort();
      return Promise.resolve();
    }
    visited = true;
    pending = consume(view, lease).finally(() => { pending = undefined; });
    return pending;
  }

  try {
    const cleanup = await host.withBaseline(identity, visit, signal);
    if (cleanup !== "disposed" || pending) return "cleanup-unconfirmed";
  } catch {
    return "cleanup-unconfirmed";
  } finally {
    lifetime.abort();
    await pending;
  }
  return duplicate || !result ? "source-rejected" : result;
}
