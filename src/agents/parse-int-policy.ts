import { isDeepStrictEqual } from "node:util";
import type { RepositoryIssue, TaskInput } from "../types.js";
import type { ScanEvidence } from "./repository-scanner/index.js";

const rule = "typescript:S7773";
// A fixed, rule-specific objective survives existing task IDs, checkpoints and Omega schemas.
export const parseIntObjective = `${rule}: Qualify global parseInt as Number.parseInt`;

export function isParseIntDiagnostic(issue: RepositoryIssue, sourceRule?: string): boolean {
  // S7773 also covers other Number methods. Only recognize the two known renderings;
  // never extract code from the message or accept it through the legacy text adapter.
  const message = issue.description.trim().replace(/\.$/, "");
  return sourceRule === rule && issue.line !== undefined && /\.ts$/i.test(issue.filePath) &&
    (message === "Prefer Number.parseInt over parseInt" || message === "Prefer `Number.parseInt` over `parseInt`");
}

// Separate from the task and the workspace grant. Only offline fixture hosts supply this
// evidence to the agent factories; neither a checkpoint nor a tool payload can opt in.
export interface ParseIntFixtureOptions {
  readonly offlineFixtureEvidence?: ScanEvidence;
}

export function matchesParseIntFixture({ run, task }: TaskInput, evidence?: ScanEvidence): boolean {
  if (evidence?.verification !== "verified" || typeof evidence.revision !== "string" ||
      !Array.isArray(evidence.findings) || !isDeepStrictEqual(evidence.run, run) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(run.baseCommit) ||
      evidence.revision.toLowerCase() !== run.baseCommit.toLowerCase()) return false;
  const matches = evidence.findings.filter(item => item.issue.issueId.toLowerCase() === task.issue.issueId.toLowerCase());
  return matches.length === 1 && isDeepStrictEqual(matches[0].issue, task.issue) &&
    isParseIntDiagnostic(task.issue, matches[0].rule);
}
