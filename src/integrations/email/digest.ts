import { isDeepStrictEqual } from "node:util";
import type { WorkflowCheckpoint } from "../../types.js";
import type { RunStatus } from "../../workflow/types.js";
import type { EmailDraft, ReportChannels } from "../../agents/morning-report/index.js";
import { attemptKey, readCheckpoint, type Records } from "../../agents/morning-report/checkpoint.js";
import { renderEmail } from "../../agents/morning-report/email.js";
import { display } from "../../agents/morning-report/evidence.js";

export interface DigestInput {
  readonly channels: ReportChannels;
  readonly checkpoint: WorkflowCheckpoint;
  readonly branch?: string;
  readonly completedAt?: string;
  readonly savedWorkflow?: { status: RunStatus; excluded: number };
}

function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function reportLink(value?: string): string | undefined {
  if (!value || !/^https:\/\//i.test(value) || display(value) !== value || /[\s\\]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || [...url.searchParams.keys()].some(key => /auth|key|token|secret|pass|sig/i.test(key))) return;
    return url.href;
  } catch { return; }
}

// A local directory or owner/name alone doesn't establish a GitHub remote.
function githubLinks(repository: string, baseCommit: string): [string, string][] {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(repository);
  if (!match || /^\.+$/.test(match[2])) return [];
  const repo = `https://github.com/${match[1]}/${match[2]}`;
  const links: [string, string][] = [["GitHub repository", repo]];
  if (/^[a-f0-9]{40}$/i.test(baseCommit)) links.push(["Base commit", `${repo}/commit/${baseCommit}`]);
  return links;
}

// A failed repair can mark a task as conflicted without contradicting any verifier result.
// Keep the recorded attempt count even when the outcome breakdown cannot be trusted.
function verificationOutcomes({ checkpoint, verifications, repairs, timeline }: Records): string {
  if (!verifications.size) return "None recorded";
  const conflict = "Conflicting evidence — review required";
  const retries = new Map(checkpoint.tasks.map(task => [task.taskId, task.retryCount]));
  for (const row of checkpoint.verifications) {
    const key = attemptKey(row);
    if (!isDeepStrictEqual(row, verifications.get(key)) || row.retryCount > retries.get(row.taskId)!) return conflict;
    const repair = repairs.get(key);
    if (repair && (repair.outcome.status === "failed" || repair.outcome.change.patchRef !== row.patchRef ||
        Date.parse(row.endedAt) < Date.parse(repair.endedAt))) return conflict;
    if (row.outcome.status === "succeeded" && row.checks.some(check => check.status === "failed")) return conflict;
  }
  for (const { step, status } of timeline) {
    if (step.agent !== "quality-verifier" || (status !== "succeeded" && status !== "failed")) continue;
    const result = verifications.get(attemptKey(step));
    if (result && result.outcome.status !== status) return conflict;
  }
  const passed = [...verifications.values()].filter(row => row.outcome.status === "succeeded").length;
  return `${passed} succeeded · ${verifications.size - passed} failed`;
}

function overview({ channels, checkpoint, branch, completedAt }: DigestInput): [string, string | number][] {
  const { report, metrics, checkpoint: identity } = channels.dashboard;
  const records = readCheckpoint(checkpoint);
  const { repairs, verifications } = records;
  if (metrics.verificationAttempts !== verifications.size || !isDeepStrictEqual(report.run, checkpoint.run) ||
      identity.id !== checkpoint.id || identity.phase !== checkpoint.phase ||
      identity.createdAt !== checkpoint.createdAt || !isDeepStrictEqual(identity.nextStep, checkpoint.nextStep)) {
    throw new Error("Report and checkpoint do not match.");
  }
  const attempted = new Set([...repairs.values(), ...verifications.values()].map(row => row.taskId));
  const unresolved = new Set(report.unresolved.map(task => task.issue.issueId));
  const elapsed = completedAt ? Date.parse(completedAt) - Date.parse(report.run.startedAt) : metrics.elapsedToCheckpointMs;
  if (completedAt !== undefined && (!completedAt.endsWith("Z") || !Number.isFinite(elapsed) || elapsed === null || elapsed < 0)) {
    throw new Error("Invalid completion time.");
  }
  return [
    ["Repository", report.run.repository], ["Branch", branch?.trim() ? display(branch) : "Not recorded"],
    ["Workflow checkpoint", identity.phase],
    [completedAt ? "Execution duration" : "Elapsed to checkpoint", elapsed === null ? "Unknown" : `${elapsed} ms`],
    ["Total findings recorded", metrics.findings], ["Tasks attempted (recorded results)", attempted.size],
    ["Verified repair candidates", metrics.verified], ["Unresolved tasks", metrics.unresolved],
    ["Unresolved issues (including unplanned)", unresolved.size + metrics.unplanned],
    ["Failed tasks", checkpoint.tasks.filter(task => task.status === "failed").length],
    ["Task retries", metrics.taskRetries], ["Recovered tasks", channels.dashboard.recovery.recovered.length],
    ["Verification attempts", metrics.verificationAttempts], ["Verification outcomes", verificationOutcomes(records)]
  ];
}

export function composeDigest(input: DigestInput, dashboardUrl?: string): EmailDraft {
  const { dashboard, email } = input.channels;
  const rows = overview(input);
  if (input.savedWorkflow) {
    rows.unshift(["Workflow outcome", input.savedWorkflow.status],
      ["Excluded findings without a task (not repairs)", input.savedWorkflow.excluded]);
  }
  // Only insert the agent's escaped draft, never arbitrary HTML from an external caller.
  if (!isDeepStrictEqual(email, renderEmail(dashboard)) || /[\r\n]/.test(email.subject)) throw new Error("Invalid email draft.");
  const { repository, baseCommit } = dashboard.report.run;
  const links = githubLinks(repository, baseCommit);
  // Historical delivery must not add a current link that was absent from the reviewed preview.
  const url = input.savedWorkflow ? undefined : reportLink(dashboardUrl);
  const title = "Morning briefing";
  const footer = "CodeGuardian AI · Team Binary Bandits";
  const text = [title, ...rows.map(([name, value]) => `${name}: ${value}`), "", email.text, "",
    ...links.map(([label, href]) => `${label}: ${href}`), ...(url ? [`View Full Report: ${url}`] : []), footer].join("\n");

  const summary = `<tr><td class="pad" style="padding:20px 28px;background:#f1f7fc">
    <h2 style="margin:0 0 12px;font-size:20px;color:#14375b">${title}</h2>
    <table width="100%" cellpadding="0" cellspacing="0" style="font:14px/1.5 Arial,sans-serif;table-layout:fixed;color:#20354e">
    ${rows.map(([name, value]) => `<tr><th scope="row" align="left" style="padding:5px 4px 5px 0;width:52%">${name}</th>
      <td style="padding:5px 0;word-break:break-word">${escape(String(value))}</td></tr>`).join("")}
    </table></td></tr>`;
  const ending = `<tr><td class="pad" align="center" style="padding:20px 28px;background:#eaf1f8">
    ${links.map(([label, href]) => `<a style="color:#14538b" href="${escape(href)}">${label}</a>`).join(" · ")}
    ${url ? `<p><a href="${escape(url)}" style="display:inline-block;background:#14538b;color:white;padding:12px 22px;border-radius:5px;text-decoration:none;font-weight:bold">View Full Report</a></p>` : ""}
    <p style="font-size:13px;color:#385470;margin:12px 0 0">${footer}</p></td></tr>`;
  // The existing renderer emits a single presentation table. Keep its head,
  // responsive stylesheet and all detail rows intact; fail closed on template drift.
  const headerEnd = email.html.indexOf("</tr>");
  const tableEnd = email.html.lastIndexOf("</table>");
  if (headerEnd < 0 || tableEnd <= headerEnd) throw new Error("Unsupported draft layout.");
  const html = email.html.slice(0, headerEnd + 5) + summary + email.html.slice(headerEnd + 5, tableEnd) + ending + email.html.slice(tableEnd);
  const subject = input.savedWorkflow
    ? `[${input.savedWorkflow.status}] ${email.subject} tasks · Excluded findings without a task: ${input.savedWorkflow.excluded}`
    : email.subject;
  return { subject, html, text };
}
