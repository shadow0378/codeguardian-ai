import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildDashboard } from "../../agents/morning-report/dashboard.js";
import { readPublication } from "../../server/readers/files.js";
import { savedReport } from "../../server/services/report.js";
import { checked } from "../../server/validation.js";
import { isRunId, parseStoredRun } from "../../workflow/store.js";
import { agents } from "../../workflow/types.js";
import { composeDigest } from "./digest.js";

/** Read one publication, never a derived dashboard, a writer lock or a resumed workflow. */
export async function persistedPreview(id: string, runsRoot = "runs") {
  if (!isRunId(id)) throw new Error("Invalid workflow run ID.");
  const dir = resolve(runsRoot, id);
  const raw = await readPublication(dir, join(dir, "checkpoint.json"), 32 * 1024 * 1024);
  if (!raw) throw new Error("Workflow checkpoint unavailable.");
  const { state, records } = parseStoredRun(raw, id);
  const { channels, branch, mode, stage, status, delivery, endedAt } = state;
  const { checkpoint } = records;
  const { workflowId, repository, baseCommit, startedAt } = checkpoint.run;
  if (!channels || stage !== "done" || status === "running" || ![branch, repository].every(value =>
    typeof value === "string" && !value.split("/").some(part => part === "." || part === ".."))) {
    throw new Error("Workflow report unavailable.");
  }
  checked("run", { workflowRunId: id, workflowId, repository, baseCommit, branch, mode, stage, status,
    delivery, startedAt, endedAt: endedAt ?? null, nextStep: null, totals: null });
  const report = checked("report", savedReport(records, channels.dashboard));

  // Agent 5 snapshots its input before emitting its own running/succeeded events.
  // Check even fields omitted by the public API against that original evidence.
  const timeline = records.timeline.filter(event => event.step.agent !== agents.report);
  const expected = buildDashboard({ ...records, timeline }, report.generatedAt);
  if (!isDeepStrictEqual(channels.dashboard, expected)) throw new Error("Inconsistent saved report.");
  // Reuse the saved draft and the same checkpoint-time briefing as workflow dispatch.
  return { mode, draft: composeDigest({ channels, checkpoint, branch }) };
}
