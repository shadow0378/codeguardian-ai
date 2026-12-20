import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildDashboard } from "../../agents/morning-report/dashboard.js";
import { reasons } from "../../agents/task-planner/policy.js";
import { readPublication } from "../../server/readers/files.js";
import { readDigest } from "../../server/readers/email.js";
import { savedReport } from "../../server/services/report.js";
import { checked } from "../../server/validation.js";
import { isRunId, parseStoredRun } from "../../workflow/store.js";
import { agents } from "../../workflow/types.js";
import { readConfig } from "./config.js";
import { createDelivery, type Dependencies } from "./delivery.js";
import { composeDigest } from "./digest.js";
import { defaultRoot } from "./records.js";

/** Read one publication, never a derived dashboard, a writer lock or a resumed workflow. */
async function readReport(id: string, runsRoot = "runs") {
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
  // A duplicate planner decision may refer to a finding that also has a task.
  const issues = new Map(checkpoint.issues.map(issue => [issue.issueId, issue]));
  const planned = new Set(checkpoint.tasks.map(task => task.issue.issueId));
  const excluded = new Set<string>();
  for (const decision of state.exclusions) {
    if (!decision.issue || !isDeepStrictEqual(issues.get(decision.issue.issueId), decision.issue) ||
        !Object.hasOwn(reasons, decision.code) || decision.code === "PLANNED") throw new Error("Invalid exclusion evidence.");
    if (!planned.has(decision.issue.issueId)) excluded.add(decision.issue.issueId);
  }
  const input = { channels, checkpoint, branch, savedWorkflow: { status, excluded: excluded.size } };
  const draft = composeDigest(input);
  // Bind operator review to this publication and its rendered message, not mutable preview files.
  const previewId = createHash("sha256").update(raw).update(JSON.stringify(draft)).digest("hex");
  return { state, input, draft, previewId };
}

export async function persistedPreview(id: string, runsRoot?: string) {
  const { state, draft, previewId } = await readReport(id, runsRoot);
  return { mode: state.mode, draft, previewId };
}

/** A separate operator action, never a workflow resume or a rewrite of its original receipt. */
export async function sendFinalizedReport(id: string, confirmation: string,
  { approvedRecipient, runsRoot, env = process.env, root = defaultRoot, connect, wait }:
  Dependencies & { runsRoot?: string; approvedRecipient?: string }) {
  if (!isRunId(id)) return { status: "invalid", code: "INVALID_RUN" };
  const initial = { workflowRunId: id, attempts: 0 };
  if (!env.EMAIL_ENABLED || env.EMAIL_ENABLED === "false") return { ...initial, status: "disabled" };
  if (env.EMAIL_ENABLED !== "true") return { ...initial, status: "invalid", code: "INVALID_ENABLED" };
  const config = readConfig(env);
  if (typeof config === "string") return { ...initial, status: "invalid", code: config };
  if (config.recipients.length !== 1 || config.recipients[0] !== approvedRecipient) {
    return { ...initial, status: "not_authorized", code: "RECIPIENT_NOT_APPROVED" };
  }

  let report;
  try {
    report = await readReport(id, runsRoot);
  } catch {
    return { ...initial, status: "invalid", code: "INVALID_REPORT" };
  }
  const { state, input, previewId } = report;
  const { endedAt, delivery, status, checkpoint } = state;
  const last = state.logs.at(-1);
  if (state.mode !== "live" || !endedAt || state.receipt || state.omega?.phase !== "finished" ||
      last?.kind !== "workflow.completed" || last.status !== status ||
      Date.parse(endedAt) < Date.parse(input.channels.dashboard.report.generatedAt) ||
      Date.parse(endedAt) < Date.parse(checkpoint.run.startedAt)) {
    return { ...initial, status: "invalid", code: "FINALIZED_LIVE_REPORT_REQUIRED" };
  }
  const { metrics, report: saved } = input.channels.dashboard;
  if (saved.errors.some(error => error.code === "EVIDENCE_MISMATCH") ||
      (status === "succeeded" && (checkpoint.phase !== "finished" || metrics.unresolved || metrics.unplanned || state.exclusions.length)) ||
      (status === "partial" && (checkpoint.phase !== "waiting" || input.savedWorkflow.excluded !== metrics.unplanned)) ||
      (status === "failed" && checkpoint.phase !== "failed") || (status === "cancelled" && checkpoint.phase !== "waiting")) {
    return { ...initial, status: "invalid", code: "INCONSISTENT_REPORT" };
  }
  if (confirmation !== previewId) return { ...initial, status: "not_authorized", code: "PREVIEW_MISMATCH" };
  // A historical handoff must block a second send even if its claim store is lost.
  if (delivery !== "disabled") return { ...initial, status: "not_authorized", code: "PRIOR_WORKFLOW_HANDOFF" };
  try {
    // Honor even an unreadable/unfinished publication. createDelivery still acquires the
    // exclusive digest claim if this read races another sender.
    const prior = await readDigest(root, id);
    if (prior.status !== "not_found") {
      return { workflowRunId: id, status: prior.status === "accepted" ? "duplicate" : prior.status, attempts: prior.attempts };
    }
  } catch {
    return { ...initial, status: "failed", code: "STORAGE_UNAVAILABLE" };
  }
  if (env.EMAIL_ENABLED !== "true" || !isDeepStrictEqual(config, readConfig(env))) {
    return { ...initial, status: "not_authorized", code: "CONFIGURATION_CHANGED" };
  }
  return createDelivery({ env, root, connect, wait }, "digest")({ ...input, authorized: true });
}
