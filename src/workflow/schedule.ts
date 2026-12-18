import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { planOmegaDurableTaskSchedule } from "@future-agi/omega-core";
import { sha256 } from "../agents/code-repair/index.js";
import { resumeWorkflow, startWorkflow } from "./orchestrator.js";
import { atomic, readPrivate, withRun } from "./store.js";
import type { Target, WorkflowOptions } from "./types.js";

const sixHours = 6 * 60 * 60 * 1000;
interface Shift {
  mode: WorkflowOptions["mode"];
  repository: string;
  branch: string;
  startedAt: number;
  intervalMs: number;
  lastRunAt?: string;
  completed: string[];
  active?: { id: string; target: Target };
}

async function persist(dir: string, shift: Shift) {
  await atomic(join(dir, "schedule.json"), JSON.stringify({ shift, digest: sha256(JSON.stringify(shift)) }));
}

/** Explicit opt-in. No background timers, work or scheduler registration on import. */
export async function openShift(target: Pick<Target, "repository" | "branch">,
                                options: WorkflowOptions, intervalMinutes = 30) {
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 360) {
    throw new Error("Expected a 5–360 minute cadence.");
  }
  const id = `shift-${randomUUID()}`;
  return withRun(options.root, id, true, async dir => {
    await persist(dir, { repository: target.repository, branch: target.branch, mode: options.mode,
      startedAt: Date.now(), intervalMs: intervalMinutes * 60_000, completed: [] });
    return id;
  });
}

/** Invoke from an external scheduler with the current trusted branch revision. Coalesce missed ticks. */
export function tickShift(id: string, target: Target, options: WorkflowOptions) {
  return withRun(options.root, id, false, async dir => {
    const { shift, digest }: { shift: Shift; digest: string } = JSON.parse(await readPrivate(join(dir, "schedule.json")));
    if (sha256(JSON.stringify(shift)) !== digest || shift.mode !== options.mode ||
        shift.repository !== target.repository || shift.branch !== target.branch) throw new Error("Shift identity mismatch.");
    const remaining = shift.startedAt + sixHours - Date.now();
    if (remaining <= 0 || options.signal?.aborted) return { action: "closed" };
    const plan = planOmegaDurableTaskSchedule({
      scheduleId: id, taskId: "maintenance", cadence: "interval", intervalMs: shift.intervalMs, lastRunAt: shift.lastRunAt
    });
    if (!shift.active) {
      if (!plan.due) return { action: "not_due", next: plan.dueState.nextRunAt };
      shift.lastRunAt = plan.generatedAt;
      if (shift.completed.includes(target.baseCommit.toLowerCase())) {
        await persist(dir, shift);
        return { action: "unchanged" };
      }
      const { repository, branch, baseCommit } = target;
      shift.active = { id: sha256(`${id}:${plan.nextEpochId}`), target: { repository, branch, baseCommit } };
      await persist(dir, shift);
    }
    const active = shift.active;
    const deadline = AbortSignal.timeout(remaining);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
    const exists = await stat(join(dir, "..", active.id)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    const status = exists ? await resumeWorkflow(active.id, { ...options, signal })
      : await startWorkflow(active.target, { ...options, signal }, active.id);
    shift.completed.push(active.target.baseCommit.toLowerCase());
    delete shift.active;
    await persist(dir, shift);
    return { action: exists ? "resumed" : "started", status };
  });
}
