import { unifiedDiff } from "@future-agi/omega-core";
import type { RepairCandidate, TaskInput } from "../../types.js";
import { RepairFailure, sha256 } from "./workspace.js";

/** Each store lives only as long as its authorised agent. References are opaque
 * to the workflow; only the local resolver exposes source or diff content. */
export class PatchStore {
  readonly #patches = new Map<string, string>();

  resolve = (ref: string): string | undefined => this.#patches.get(ref);

  publish({ run, task }: TaskInput, before: string, after: string, summary: string,
          dryRun: boolean, checkDeadline: () => void): RepairCandidate {
    const path = task.issue.filePath;
    const diff = unifiedDiff(path, before, after);
    if (!diff) throw new RepairFailure("DIFF_UNAVAILABLE", "Could not generate a bounded, nonempty patch.");
    const patch = `${diff}\n`;
    const digest = sha256(JSON.stringify([run.workflowRunId, task.taskId, task.retryCount,
      run.baseCommit, sha256(before), patch]));
    const patchRef = `${dryRun ? "preview" : "patch"}:sha256:${digest}`;
    checkDeadline();
    this.#patches.set(patchRef, patch);
    return Object.freeze({ patchRef, changedFiles: Object.freeze([path]),
      summary: dryRun ? `Dry-run proposal: ${summary}` : summary });
  }
}
