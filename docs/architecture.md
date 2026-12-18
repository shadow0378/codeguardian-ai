# CodeGuardian AI: overnight repository maintenance

Team Binary Bandits · Shreyan and Monish · Night Shift hackathon

This is the design for five agents, not a running workflow. The [shared contracts](../src/types.ts)
let the team build each role independently. The [current Omega workflow](../omega.workflow.json)
still routes input through one `echo` agent, a required approval, and final output.

## Handoffs

Use `AgentInput<"code-repair">` and `AgentOutput<"code-repair">`, for example, to get the exact
payloads from `AgentContracts`. The keys below are application roles, not registered Omega agents.

| Role | Input | Responsibility and output |
| --- | --- | --- |
| Repository Scanner (`repository-scanner`) | `RunContext` | Inspect the repository at `baseCommit` without editing it. Return `ScanResult` with the same run and a `RepositoryIssue` per finding. |
| Task Planner (`task-planner`) | `ScanResult` | Order findings by severity and return a `MaintenanceTask[]` in execution order. Give each task its issue, objective, ID and retry budget. Mark out-of-scope work `skipped` with a reason. |
| Code Repair (`code-repair`) | `TaskInput` (run and one task) | Return a `RepairResult` with either a candidate patch, changed files and summary, or a structured failure. A candidate is not a verified fix. |
| Quality Verifier (`quality-verifier`) | The same `TaskInput` plus `change` from a successful repair | Check that exact patch against the base revision. Return `VerificationResult` with `patchRef`, individual check results and the overall outcome. |
| Morning Report Generator (`morning-report-generator`) | `WorkflowCheckpoint` | Return a `MorningReport` with verified changes, unresolved tasks, errors and next steps. Produce a draft even for an empty scan or a partial run. |

A future coordinator passes the scan directly to the planner, dispatches one task at a time,
and collects results into the checkpoint. It sends `repair.outcome.change` to verification only
when `repair.outcome.status` is `succeeded`. A failed repair produces no verification request.
The report uses the full checkpoint, not just the last verifier response.

## Identity and evidence

- Keep `workflowRunId`, `traceId`, repository and `baseCommit` stable throughout a run. Use UTC
  ISO 8601 timestamps, repository-relative paths with `/`, and one-based line numbers.
- Generate issue, task and event IDs with `crypto.randomUUID()`. The planner assigns a task ID
  once. The coordinator must reject duplicate IDs and validate incoming JSON; TypeScript does
  not enforce uniqueness or validate data at runtime.
- Identify an attempt by `(taskId, retryCount)` within the run. A `patchRef` identifies an
  immutable local candidate for that attempt. An optional `commitRef` records an existing
  commit; neither reference authorizes a commit, push or publication.
- Each role emits `AgentExecutionEvent` records with the run and trace IDs, timestamp, step,
  status and message. Repair and verification steps also carry the attempt identity. Use
  `ExecutionError` for a stable code, sanitized message and retryability. Never include secrets,
  raw tool output or credentials in events, checkpoints or reports.

## Retry, resume and reporting

1. Start each task `pending` with `retryCount: 0`. Move it to `running` for repair and verification.
   A successful repair finishes the **step**, not the **task**. Only a matching verification with
   all required checks passed makes the task `succeeded`. Skipped required checks do not count.
2. On failure, keep the attempt and error. Retry only if `error.retryable` and
   `retryCount < maxRetries`. Set `retrying`, increment the count once and return to repair
   with the same task ID. Otherwise mark the task `failed`. Use `waiting` for an approval or
   other prerequisite; resuming a wait does not consume a retry.
3. At each handoff, save a `WorkflowCheckpoint`: run and findings, current tasks, attempt history,
   events and `nextStep` (`null` when finished). It shares Omega's checkpoint ID, phase and
   creation time but does not replace Omega's internal state. On resume, confirm the revision,
   task ID, retry count and patch reference before continuing. Never repeat completed work or
   resume past a pending approval.
4. Report each task once using its latest state. Put only verified candidates in `verified`;
   keep failed, skipped and unfinished tasks in `unresolved`. Include run-level errors even if
   scanning or planning ended before tasks existed.

For example, if a run stops after repair but before verification, `nextStep` points to
`quality-verifier` for that task and attempt. Resume with the saved patch. If a retry later
produces a different patch, a passing result for the old patch cannot clear the new one.

## Omega boundary

[omega.agent.json](../omega.agent.json) remains the portable source of truth. The contracts use
only type imports from the installed `@future-agi/omega-core` for workflow identity, step status,
timing and checkpoint metadata. `npm run typecheck` covers `src/` without executing agents.

The generated tools are stubs. The [first-run assessment](../.omega/first-run.json) records that
Windows cannot enforce the local sandbox's `network: "none"`, so agent shell checks are blocked
on this host. Do not weaken isolation or report unavailable checks as passed. Keep memory scoped
to the agent and workspace, and learning subject to review. The external-action warning alone
is not an enforcement mechanism: require explicit approval before external or policy-sensitive
actions. Agent implementations, persistence, workflow wiring and release are outside this foundation.
