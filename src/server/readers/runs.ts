import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isRunId, parseStoredRun } from "../../workflow/store.js";
import type { RunResponse } from "../contracts.js";
import { ApiError, requireData, storage } from "../errors.js";
import { recovery } from "../services/activity.js";
import { savedReport } from "../services/report.js";
import { historyOrder } from "../services/runs.js";
import { checked } from "../validation.js";
import { directoryExists, readPublication } from "./files.js";

const maxCheckpointBytes = 32 * 1024 * 1024;

async function snapshot(root: string, id: string) {
  requireData(isRunId(id));
  const dir = resolve(root, id);
  requireData(dirname(dir) === resolve(root));
  const raw = await readPublication(dir, join(dir, "checkpoint.json"), maxCheckpointBytes);
  if (raw === undefined) return;
  const { state, records } = parseStoredRun(raw, id);
  const { run } = records.checkpoint;
  const { branch, stage, status, mode, delivery, channels, endedAt } = state;
  requireData(typeof branch === "string" && ![branch, run.repository].some(value =>
    value.split("/").some(part => part === "." || part === "..")));
  requireData(endedAt === undefined || typeof endedAt === "string");
  const report = channels ? checked("report", savedReport(records, channels.dashboard)) : null;
  const resume = checked("recovery", recovery(state));
  const metrics = report?.metrics;
  const detail = checked("run", {
    workflowRunId: id, workflowId: run.workflowId, repository: run.repository, baseCommit: run.baseCommit,
    branch, mode, status, stage, delivery, startedAt: run.startedAt, endedAt: endedAt ?? null,
    nextStep: resume.nextStep,
    totals: metrics ? { findings: metrics.findings, tasks: metrics.tasks, verified: metrics.verified,
      unresolved: metrics.unresolved } : null
  });
  return { detail, records, report, recovery: resume };
}

export async function readRun(root: string, id: string) {
  if (!isRunId(id)) throw new ApiError("INVALID_RUN_ID");
  const run = await storage(() => snapshot(root, id));
  if (!run) throw new ApiError("RUN_NOT_FOUND");
  return run;
}

export function listRuns(root: string): Promise<RunResponse[]> {
  return storage(async () => {
    if (!await directoryExists(resolve(root))) return [];
    const entries = await readdir(root, { withFileTypes: true });
    const runs: RunResponse[] = [];
    // Keep just one private checkpoint in flight, never an unbounded Promise.all over the archive.
    for (const entry of entries) {
      if (!isRunId(entry.name)) continue;
      requireData(!entry.isSymbolicLink());
      if (!entry.isDirectory()) continue;
      const run = await snapshot(root, entry.name);
      if (run) runs.push(run.detail);
    }
    return runs.sort(historyOrder);
  });
}
