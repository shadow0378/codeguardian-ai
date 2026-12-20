import { join } from "node:path";
import type { RepairCandidate, TaskInput } from "../types.js";
import { sha256 } from "../agents/code-repair/index.js";
import { atomic, privateText, readPrivate } from "./store.js";
import type { ArtifactRef, RunState } from "./types.js";

function invalid(): never {
  throw new Error("Missing or invalid repair artifact. Restore the exact recorded patch before resuming.");
}

function file(dir: string, ref: ArtifactRef) {
  if (!/^patch:sha256:[0-9a-f]{64}$/.test(ref.patchRef)) invalid();
  return join(dir, `${ref.patchRef.slice(13)}.patch`);
}

function validate({ run, task }: TaskInput, change: RepairCandidate, ref: ArtifactRef, patch: string) {
  // Same digest preimage as Agent 3's PatchStore and Agent 4's independent applyPatch.
  const hash = sha256(JSON.stringify([run.workflowRunId, task.taskId, task.retryCount, run.baseCommit, ref.baseHash, patch]));
  if (Buffer.byteLength(patch) > 512 * 1024 || change.patchRef !== `patch:sha256:${hash}` || change.patchRef !== ref.patchRef ||
      change.changedFiles.length !== 1 || change.changedFiles[0] !== task.issue.filePath ||
      task.issue.filePath !== ref.filePath || task.retryCount !== ref.retryCount || task.taskId !== ref.taskId ||
      !/^[0-9a-f]{64}$/.test(ref.baseHash) || privateText(patch)) invalid();
}

export async function persistPatch(dir: string, input: TaskInput, baseHash: string, change: RepairCandidate,
                                   patch: string | undefined, requireSonar: boolean): Promise<ArtifactRef> {
  if (!patch) invalid();
  const ref = { taskId: input.task.taskId, retryCount: input.task.retryCount, filePath: input.task.issue.filePath,
    baseHash, patchRef: change.patchRef, requireSonar };
  validate(input, change, ref, patch);
  await atomic(file(dir, ref), patch);
  return ref;
}

export async function loadPatch(dir: string, input: TaskInput, change: RepairCandidate, ref: ArtifactRef) {
  const patch = await readPrivate(file(dir, ref), 512 * 1024).catch(invalid);
  validate(input, change, ref, patch);
  return patch;
}

export async function checkArtifacts(dir: string, state: RunState) {
  const { run, tasks, repairs, verifications } = state.checkpoint;
  let count = 0;
  for (const result of repairs) {
    if (result.outcome.status !== "succeeded") continue;
    const ref = state.artifacts[count++];
    const task = tasks.find(item => item.taskId === result.taskId);
    if (!task || !ref || task.retryCount !== result.retryCount) invalid();
    await loadPatch(dir, { run, task }, result.outcome.change, ref);
  }
  if (count !== state.artifacts.length || verifications.some(check => !state.artifacts.some(ref =>
    ref.taskId === check.taskId && ref.retryCount === check.retryCount && ref.patchRef === check.patchRef))) invalid();
}
