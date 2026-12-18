import { randomUUID } from "node:crypto";
import type { AgentExecutionEvent, AgentInput, AgentOutput } from "../../types.js";
import { readCheckpoint } from "./checkpoint.js";
import { buildDashboard, type MorningDashboard } from "./dashboard.js";
import { renderEmail, type EmailDraft } from "./email.js";

export type MorningInput = AgentInput<"morning-report-generator">;
export type MorningOutput = AgentOutput<"morning-report-generator">;
export interface ReportChannels {
  readonly dashboard: MorningDashboard;
  readonly email: EmailDraft;
}
export interface MorningReportOptions {
  readonly onReport?: (channels: ReportChannels) => void | Promise<void>;
  readonly onEvent?: (event: AgentExecutionEvent) => void;
  readonly now?: () => Date;
}

export function createMorningReportGenerator({ onReport, onEvent, now = () => new Date() }: MorningReportOptions = {}) {
  return async function generate(input: MorningInput, signal?: AbortSignal): Promise<MorningOutput> {
    signal?.throwIfAborted();
    const records = readCheckpoint(input);
    const generatedAt = now().toISOString();
    const dashboard = buildDashboard(records, generatedAt);
    const { workflowRunId, traceId } = dashboard.report.run;
    function emit(status: AgentExecutionEvent["status"], message: string) {
      try {
        onEvent?.({ eventId: randomUUID(), workflowRunId, traceId, timestamp: now().toISOString(),
          step: { agent: "morning-report-generator" }, status, message,
          ...(status === "failed" && { error: { code: "REPORT_FAILED", message, retryable: false } }) });
      } catch { /* An observer cannot change the evidence or the report decision. */ }
    }
    emit("running", "Preparing the morning report from checkpoint evidence.");
    try {
      const email = renderEmail(dashboard);
      signal?.throwIfAborted();
      await onReport?.({ dashboard: structuredClone(dashboard), email });
      emit("succeeded", "Dashboard data and email drafts prepared.");
      return dashboard.report;
    } catch {
      emit("failed", "Morning report generation did not complete.");
      throw new Error("Morning report generation did not complete.");
    }
  };
}
