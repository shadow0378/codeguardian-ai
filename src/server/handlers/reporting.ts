import type { ReportingConfig } from "../config.js";
import { ApiError } from "../errors.js";
import { readDigest } from "../readers/email.js";
import { listRuns, readRun } from "../readers/runs.js";
import type { Route } from "../routes.js";
import { activity, events } from "../services/activity.js";
import { history } from "../services/runs.js";
import { taskList } from "../services/tasks.js";
import { checked } from "../validation.js";

export async function reporting(route: Route, config: ReportingConfig) {
  if (route.name === "health") return checked("health", { status: "ok", checkedAt: new Date().toISOString() });
  if (route.name === "runs" || route.name === "latest") {
    const runs = await listRuns(config.runsRoot);
    if (route.name === "runs") return checked("runs", history(runs, route.query));
    if (!runs.length) throw new ApiError("NO_RUNS");
    return runs[0];
  }
  const { detail, records, report, recovery } = await readRun(config.runsRoot, route.id);
  switch (route.name) {
    case "run": return detail;
    case "report":
      if (!report) throw new ApiError("REPORT_NOT_READY");
      return report;
    case "agents": return checked("agents", activity(records));
    case "events": return checked("events", events(records, route.query));
    case "tasks": return checked("tasks", taskList(records));
    case "recovery": return recovery;
    case "email-status": return checked("email-status", {
      workflowRunId: route.id, delivery: detail.delivery, digest: await readDigest(config.emailRoot, route.id)
    });
  }
}
