import type { MorningDashboard } from "./dashboard.js";

export interface EmailDraft {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

// Both email alternatives use the same rows, not separate interpretations of
// the checkpoint. Absence of evidence is never presented as a clean run.
function sections(data: MorningDashboard): [string, string[]][] {
  const { report, metrics, activity, recovery, checkpoint } = data;
  return [
    ["Execution", [
      `Repository: ${report.run.repository} · Base: ${report.run.baseCommit || "not recorded"}`,
      `Run: ${report.run.workflowRunId} · Checkpoint: ${checkpoint.phase} at ${checkpoint.createdAt}`,
      `Elapsed to checkpoint: ${metrics.elapsedToCheckpointMs === null ? "unknown" : `${metrics.elapsedToCheckpointMs} ms`}`,
      `Recorded findings: ${metrics.findings} · Without tasks: ${metrics.unplanned} · Tasks: ${metrics.tasks}`,
      `Repair attempts: ${metrics.repairAttempts} · Verification attempts: ${metrics.verificationAttempts}`
    ]],
    ["Verified repairs", report.verified.map(change =>
      `${change.changedFiles.join(", ")} — ${change.summary} (attempt ${change.retryCount + 1}, ${change.patchRef})`)],
    ["Unresolved tasks", report.unresolved.map(task =>
      `${task.issue.filePath} — ${task.objective} · recorded status: ${task.status} · ${task.issue.severity}`)],
    ["Agent activity", activity.map(item =>
      `${item.agent}: ${item.events} events, ${item.failedEvents} failed, ${item.retryEvents} retrying · last: ${item.lastStatus} at ${item.lastAt}`)],
    ["Retries", [`Task retries: ${metrics.taskRetries} · Retry events: ${metrics.retryEvents} (not additive)`,
      ...data.retries.map(item => `${item.taskId}: ${item.retryCount} of ${item.maxRetries} retries used`)]],
    ["Failures and errors", data.failures.map(item =>
      `${item.source}${item.taskId ? ` · ${item.taskId} (retry ${item.retryCount})` : ""}: ${item.error.code} — ${item.error.message}`)],
    ["Recovery evidence", [
      ...recovery.recovered.map(item => `${item.taskId}: failed attempt ${item.failedAttempt + 1}, verified on attempt ${item.verifiedAttempt + 1}.`),
      ...recovery.resumptions.map(item => `${item.agent} resumed after waiting at ${item.timestamp}${item.taskId ? ` (${item.taskId})` : ""}.`)
    ]],
    ["Recommended next steps", [...report.nextSteps]]
  ];
}

export function renderEmail(data: MorningDashboard): EmailDraft {
  const { report, metrics } = data;
  const subject = `CodeGuardian AI · ${report.run.repository} · ${metrics.verified} verified, ${metrics.unresolved} unresolved`
    .replace(/[\r\n\u2028\u2029]/g, " ");
  const groups = sections(data);
  const text = [subject, report.summary, `Generated ${report.generatedAt}`,
    ...groups.map(([title, lines]) => `${title}\n${lines.length ? lines.map(line => `- ${line}`).join("\n") : "None recorded."}`)
  ].join("\n\n");
  const rows = groups.map(([title, lines]) => `<tr><td class="pad" style="padding:14px 28px;border-top:1px solid #dce3ed">
    <h2 style="font-size:17px;margin:0 0 8px;color:#14375b">${escapeHtml(title)}</h2>
    ${lines.length ? lines.map(line => `<p style="margin:6px 0">${escapeHtml(line)}</p>`).join("") : "<p>None recorded.</p>"}
  </td></tr>`).join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title>
<style>@media only screen and (max-width:520px){.pad{padding:14px!important}}</style></head>
<body style="margin:0;background:#eef2f7;color:#20354e;font:15px/1.5 Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:auto;background:white;table-layout:fixed;overflow-wrap:anywhere;word-break:break-word">
<tr><td class="pad" style="padding:24px 28px;background:#123453;color:white">
<h1 style="font-size:22px;margin:0">CodeGuardian AI · Morning report</h1>
<p>${escapeHtml(report.summary)}</p><small>Generated ${escapeHtml(report.generatedAt)}</small></td></tr>
${rows}</table></body></html>`;
  return { subject, html, text };
}
