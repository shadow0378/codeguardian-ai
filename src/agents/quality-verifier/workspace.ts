import type { AgentInput, RepairCandidate } from "../../types.js";
import { type RepairWorkspace, sha256 } from "../code-repair/index.js";
import { decodeSnapshot } from "../code-repair/workspace.js";

export type VerificationInput = AgentInput<"quality-verifier">;

/** These capabilities come from the coordinator, never from Omega tool arguments.
 * On recovery, restore both the original grant and the exact stored patch bytes. */
export interface VerificationSource {
  readonly workspace: RepairWorkspace;
  readonly candidate: RepairCandidate;
  readonly resolvePatch: (ref: string, signal: AbortSignal) => string | undefined | Promise<string | undefined>;
}

export interface Snapshot {
  readonly path: string;
  readonly text: string;
  readonly hash: string;
}

export function snapshot(path: string, text: string): Snapshot {
  return Object.freeze({ path, text, hash: sha256(text) });
}

export class VerificationFailure extends Error {
  constructor(readonly code: string, reason: string, readonly transient = false) {
    super(reason);
  }
}

/** Only immutable strings cross into checks. There is no checkout, cwd change,
 * or writable path shared by the baseline and candidate. */
export async function readBase(workspace: RepairWorkspace, signal: AbortSignal): Promise<Snapshot> {
  const bytes = await workspace.read(signal);
  signal.throwIfAborted();
  if (bytes.byteLength > 128 * 1024 || sha256(bytes) !== workspace.baseHash) {
    throw new VerificationFailure("STALE_SOURCE", "Source does not match the authorised base snapshot.");
  }
  try {
    return snapshot(workspace.authorised.task.issue.filePath, decodeSnapshot(bytes, workspace.baseHash));
  } catch {
    throw new VerificationFailure("UNSAFE_SOURCE", "Base snapshot did not pass the repair workspace policy.");
  }
}
