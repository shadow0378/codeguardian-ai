import type { Page, PageRequest, RunResponse, RunsResponse, RunSummary } from "../contracts.js";
import { ApiError } from "../errors.js";

export function page<T>(rows: T[], { limit, cursor }: PageRequest, key: (row: T) => string): Page<T> {
  const start = cursor === undefined ? 0 : rows.findIndex(row => key(row) === cursor) + 1;
  if (cursor !== undefined && start === 0) throw new ApiError("STALE_CURSOR");
  const items = rows.slice(start, start + limit);
  return { items, nextCursor: start + limit < rows.length ? key(items[items.length - 1]) : null };
}

export function historyOrder(a: RunResponse, b: RunResponse) {
  const byTime = Date.parse(b.startedAt) - Date.parse(a.startedAt);
  if (byTime || a.workflowRunId === b.workflowRunId) return byTime;
  return a.workflowRunId < b.workflowRunId ? -1 : 1;
}

export function history(runs: RunResponse[], query: PageRequest): RunsResponse {
  const { items, nextCursor } = page(runs, query, row => row.workflowRunId);
  return { nextCursor, items: items.map((row): RunSummary => {
    const { workflowRunId, repository, branch, mode, status, stage, startedAt, endedAt, totals } = row;
    return { workflowRunId, repository, branch, mode, status, stage, startedAt, endedAt, totals };
  }) };
}
