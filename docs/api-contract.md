# CodeGuardian AI reporting API — Phase 6.6A

**Proposal for review, not a running API.** Binary Bandits · Night Shift Hackathon · Shreyan Gajam (backend) → Monish (React).

The React dashboard reads this API. The automated email digest is a separate, approved workflow action. These are the only two reporting channels. No request starts, resumes, approves, repairs, verifies or sends anything.

## Dashboard quick start

- Development base: `http://localhost:3001/api`. Bind only to loopback. If 3001 is occupied, agree on an explicit alternate loopback port rather than silently changing the URL. The only development browser origin is `http://localhost:5173`.
- Start with `GET /api/runs/latest`, then use its **logical** `workflowRunId` for all tabs. Do not keep resolving `latest` between tabs. A new run may start, and an Omega runtime ID can change on resume.
- Success is `200` with the indicated object, **no outer envelope**. Errors use `ErrorResponse`. JSON is UTF-8 (`application/json; charset=utf-8`), `Cache-Control: no-store`. No request body, cookies, credentials or custom headers. Request parameters below are exhaustive.
- Every endpoint uses the shared types and error rules below. All response keys are required unless a union explicitly selects a different shape. `null` means unavailable or inapplicable, `0` is a measured count, and `[]` means no entries **recorded** in that collection. Neither zero nor an empty list proves a successful scan. Do not replace `null` with zero.
- All examples are **illustrative JSON**, using synthetic IDs and offline workflow scenarios. Examples can show different runs or different snapshots. They are not evidence of a live scan or email submission.

| Method and URL | Parameters | 200 body | Additional errors beyond common errors |
| --- | --- | --- | --- |
| `GET /api/health` | None | `HealthResponse` | None |
| `GET /api/runs` | Optional `limit`, `cursor` | `RunsResponse` | 409 `STALE_CURSOR`, 503 `DATA_UNAVAILABLE` |
| `GET /api/runs/latest` | None | `RunResponse` | 404 `NO_RUNS`, 503 `DATA_UNAVAILABLE` |
| `GET /api/runs/:runId` | Path `runId` | `RunResponse` | Run errors |
| `GET /api/runs/:runId/report` | Path `runId` | `ReportResponse` | Run errors, 409 `REPORT_NOT_READY` |
| `GET /api/runs/:runId/agents` | Path `runId` | `AgentsResponse` | Run errors |
| `GET /api/runs/:runId/tasks` | Path `runId` | `TasksResponse` | Run errors |
| `GET /api/runs/:runId/events` | Path `runId`; optional `limit`, `cursor` | `EventsResponse` | Run errors, 409 `STALE_CURSOR` |
| `GET /api/runs/:runId/recovery` | Path `runId` | `RecoveryResponse` | Run errors |
| `GET /api/runs/:runId/email-status` | Path `runId` | `EmailStatusResponse` | Run errors |

### Identifiers and paging

`runId` is the exact, case-sensitive `checkpoint.run.workflowRunId`, not necessarily a UUID. Match the entire ASCII string against `^[a-z0-9][a-z0-9_-]{0,79}$`; reject `^(con|nul|prn|aux|com\d|lpt\d)$` as the store does. This accommodates UUIDs, scheduled hexadecimal IDs and named runs. Reject encoded path segments, separators inside IDs, backslashes, dot segments, NULs and malformed escapes **before** URL normalization or filesystem access. Never lowercase or trim input.

The literal `/api/runs/latest` takes precedence over `:runId`. The store also permits the ID `latest`: use the exact path token `~latest` for that one ID in **all** `:runId` routes. Map that token to `latest` before the ID check; no other escapes or aliases. A bare `latest` in a subresource path (for example `/api/runs/latest/tasks`) gives 400 `INVALID_RUN_ID`, not a moving shortcut. Responses and query cursors always use the actual ID.

| Collection | Default `limit` | Order | `cursor` value |
| --- | ---: | --- | --- |
| Runs | 20 | `startedAt` newest first; ties by `workflowRunId` ascending ASCII | Last returned `workflowRunId` |
| Events | 50 | `timestamp` oldest first; ties in first recorded order | Last returned event UUID in this run |

Omit `cursor` for page one. `limit` is a decimal integer 1–100 without signs, whitespace, fractions or leading zeros. Reject unknown, empty or repeated query parameters and malformed cursors with 400 `INVALID_QUERY`. Validate a run cursor like a stored ID, an event cursor as a UUID. Return **strictly after** the anchor, at most `limit` items. Return its last item's ID as `nextCursor` only if more exist, otherwise `null` (also on empty pages). Pass `nextCursor` back unchanged as `cursor`. A valid anchor absent from that collection gives 409 `STALE_CURSOR`; restart at page one. Each request reads current durable evidence, not a frozen multi-page snapshot. Refresh from page one for new runs or late events; reconcile by ID.

### Shared wire types

The TypeScript blocks in the endpoint sections form one standalone contract. `Utc` is ISO 8601 UTC with milliseconds and `Z`, e.g. `2026-01-05T00:00:00.000Z`. Counts, retry indexes and millisecond durations are non-negative integers. IDs are opaque to React. Fields from the [shared contracts](../src/types.ts) and [workflow state](../src/workflow/types.ts) are selected, never serialized wholesale.

```ts
type Utc = string;
type UUID = string;
type RunId = string;
type RunStatus = "running" | "succeeded" | "partial" | "failed" | "cancelled";
type Stage = "scan" | "plan" | "repair" | "verify" | "report";
type ExecutionStatus = "pending" | "running" | "retrying" | "succeeded" | "failed" | "skipped" | "waiting";
type WorkflowDelivery = "disabled" | "pending" | "sending" | "sent" | "failed" | "uncertain";
type TaskAgent = "code-repair" | "quality-verifier";
type RunAgent = "repository-scanner" | "task-planner" | "morning-report-generator";
type AgentName = RunAgent | TaskAgent;
interface Attempt { taskId: UUID; retryCount: number }
type AgentStep = { agent: RunAgent } | ({ agent: TaskAgent } & Attempt);
interface Problem { code: string; retryable: boolean }
```

`retryCount: 0` is the original attempt. Task steps always include **both** attempt fields; other steps include neither. `Problem` is the safe projection of an execution error: known application code or `UNCLASSIFIED`, never arbitrary text, and the recorded retryability. It is not an HTTP error or permission to retry.

### Error responses

```ts
type ErrorCode = "INVALID_REQUEST" | "INVALID_QUERY" | "INVALID_RUN_ID" | "FORBIDDEN"
  | "ROUTE_NOT_FOUND" | "RUN_NOT_FOUND" | "NO_RUNS" | "METHOD_NOT_ALLOWED"
  | "REPORT_NOT_READY" | "STALE_CURSOR" | "DATA_UNAVAILABLE" | "INTERNAL_ERROR";
interface ErrorResponse { error: { code: ErrorCode; message: string } }
```

| Scope | HTTP and code | Meaning / client action |
| --- | --- | --- |
| Common | 400 `INVALID_REQUEST` / `INVALID_QUERY` | Invalid request target or body / invalid query. Correct it before retrying. |
| Common | 403 `FORBIDDEN` | Host or origin denied. No CORS permission for a rejected origin. |
| Common | 404 `ROUTE_NOT_FOUND` / 405 `METHOD_NOT_ALLOWED` | Unknown path / unsupported method on a known route (`Allow: GET, OPTIONS`). |
| Common | 500 `INTERNAL_ERROR` | Unexpected server error; no internals returned. |
| Run errors | 400 `INVALID_RUN_ID` | Invalid identifier; no storage lookup. |
| Run errors | 404 `RUN_NOT_FOUND` | No published run with that ID. |
| Latest | 404 `NO_RUNS` | Show empty history, not a failed execution. |
| Report | 409 `REPORT_NOT_READY` | The run exists but no report is persisted. Keep other tabs available. |
| Pages | 409 `STALE_CURSOR` | Restart this collection. |
| Run errors, history, latest | 503 `DATA_UNAVAILABLE` | Storage unavailable, unsafe or inconsistent evidence, or unsupported state. Do not substitute zeros or stale views. |

Use `code` for branching. `message` is fixed, client-safe English, never an exception, path, raw identifier or upstream response. A failed or cancelled **workflow** is still a successful HTTP read.

**Example 400 — ErrorResponse**

```json
{"error":{"code":"INVALID_RUN_ID","message":"Invalid run identifier."}}
```

**Example 409 — ErrorResponse**

```json
{"error":{"code":"REPORT_NOT_READY","message":"No report has been recorded for this run."}}
```

## 1. GET /api/health

No parameters. Process liveness only; `checkedAt` is the server's response time. No disk check, workflow execution, SMTP connection or SonarQube request. `ok` does not certify any of them.

```ts
interface HealthResponse { status: "ok"; checkedAt: Utc }
```

**Example 200 — HealthResponse**

```json
{"status":"ok","checkedAt":"2026-01-05T00:02:00.000Z"}
```

## 2. GET /api/runs

Optional `limit`, `cursor` as above. Include unfinished, offline and live runs. `totals` is a subset of **persisted report metrics** or `null` before publication. `endedAt` is `null` until the workflow has finalized, including its email decision. The first page with no runs is `{"items":[],"nextCursor":null}`.

```ts
interface ReportTotals { findings: number; tasks: number; verified: number; unresolved: number }
interface RunSummary {
  workflowRunId: RunId;
  repository: string;
  branch: string;
  mode: "offline" | "live";
  status: RunStatus;
  stage: Stage | "done";
  startedAt: Utc;
  endedAt: Utc | null;
  totals: ReportTotals | null;
}
interface RunsResponse { items: RunSummary[]; nextCursor: RunId | null }
```

**Example 200 — RunsResponse** (`GET /api/runs?limit=1`; next request: `GET /api/runs?limit=1&cursor=demo-2`)

```json
{
  "items": [{
    "workflowRunId": "demo-2", "repository": "offline/codeguardian-demo", "branch": "feature/fixture",
    "mode": "offline", "status": "running", "stage": "verify",
    "startedAt": "2026-01-05T00:02:00.000Z", "endedAt": null, "totals": null
  }],
  "nextCursor": "demo-2"
}
```

## 3. GET /api/runs/latest

No parameters. The first run in history order, **not** the most recently modified directory, last success or most recent report. Same body as run detail, including when still running. `baseCommit` is the recorded full Git SHA (40 or 64 hex characters). `nextStep` is the application step, not an Omega node or a claim that work is executing.

```ts
interface RunResponse extends RunSummary {
  workflowId: string;
  baseCommit: string;
  nextStep: AgentStep | null;
  delivery: WorkflowDelivery;
}
```

**Example 200 — RunResponse** (latest run, awaiting verification)

```json
{
  "workflowRunId": "demo-2", "repository": "offline/codeguardian-demo", "branch": "feature/fixture",
  "mode": "offline", "status": "running", "stage": "verify",
  "startedAt": "2026-01-05T00:02:00.000Z", "endedAt": null, "totals": null,
  "workflowId": "codeguardian-night-shift", "baseCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "nextStep": {"agent":"quality-verifier","taskId":"10000000-0000-8000-8000-000000000002","retryCount":0},
  "delivery": "disabled"
}
```

## 4. GET /api/runs/:runId

Required `runId`; no query. Returns `RunResponse` above. `stage` is the saved application position, `status` the recorded workflow outcome so far. A run can have `stage: "done"`, `nextStep: null` and report totals while `endedAt` is still `null`. A saved `running` status is not a heartbeat. `delivery` is the workflow's own state, not proof of receipt.

**Example 200 — RunResponse** (`GET /api/runs/demo-1`)

```json
{
  "workflowRunId": "demo-1", "repository": "offline/codeguardian-demo", "branch": "feature/fixture",
  "mode": "offline", "status": "succeeded", "stage": "done",
  "startedAt": "2026-01-05T00:00:00.000Z", "endedAt": "2026-01-05T00:01:00.100Z",
  "totals": {"findings":1,"tasks":1,"verified":1,"unresolved":0},
  "workflowId": "codeguardian-night-shift", "baseCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "nextStep": null, "delivery": "disabled"
}
```

## 5. GET /api/runs/:runId/report

Required `runId`; no query. Read the saved [MorningDashboard](../src/agents/morning-report/dashboard.ts), never generate one on GET. An absent report gives 409; an existing report with zero results or a failed workflow gives 200. A malformed saved report gives 503. Use `(taskId, retryCount)` to join `verified` and `unresolved` to tasks; neither array contains patches or candidate objects.

```ts
interface ReportMetrics extends ReportTotals {
  unplanned: number;
  repairAttempts: number;
  verificationAttempts: number;
  taskRetries: number;
  retryEvents: number;
  recordedErrors: number;
  elapsedToCheckpointMs: number | null;
}
interface ReportResponse {
  workflowRunId: RunId;
  generatedAt: Utc;
  summary: string | null;
  metrics: ReportMetrics;
  verified: Attempt[];
  unresolved: Attempt[];
  errors: Problem[];
  nextSteps: (string | null)[];
}
```

- Copy the eleven saved metrics. `findings` counts distinct recorded issue IDs; `unplanned` counts those without a task, **not** planner exclusions. `verified` counts reconciled candidates, not repairs attempted, passed checks, commits or deployments. A task marked `succeeded` can still be unresolved if evidence conflicts.
- Repair and verification attempts count distinct `(taskId, retryCount)` per operation. `taskRetries` sums task retry counts; `retryEvents` counts `retrying` events, including service retries. Never add them. `recordedErrors` counts reconciled errors, even on a recovered run. `elapsedToCheckpointMs` is start to report checkpoint, not end-to-end duration; it can be `null` for inconsistent timing.
- `summary` and each recommendation are plain text only when they match the [generator's fixed templates](../src/agents/morning-report/evidence.ts) and validated metrics, task locations and retry budgets. Use `null` in place of withheld text. Project `report.errors` to `Problem[]`; do not copy messages. Preserve report order.

**Example 200 — ReportResponse** (`GET /api/runs/demo-1/report`)

```json
{
  "workflowRunId": "demo-1", "generatedAt": "2026-01-05T00:01:00.010Z",
  "summary": "Finished checkpoint: 1 verified repairs, 0 unresolved tasks, 0 recorded errors.",
  "metrics": {
    "findings": 1, "unplanned": 0, "tasks": 1, "verified": 1, "unresolved": 0,
    "repairAttempts": 1, "verificationAttempts": 1, "taskRetries": 0, "retryEvents": 0,
    "recordedErrors": 0, "elapsedToCheckpointMs": 60000
  },
  "verified": [{"taskId":"10000000-0000-8000-8000-000000000001","retryCount":0}],
  "unresolved": [], "errors": [], "nextSteps": []
}
```

## 6. GET /api/runs/:runId/agents

Required `runId`; no query. Return all five roles in scan, plan, repair, verify, report order. Use the full persisted **agent** timeline described in §8, not just `dashboard.activity`: Agent 5 builds that snapshot before emitting its own events. Count events, not tool invocations. `failedEvents` and `retryEvents` count only `failed` and `retrying` respectively. Last status/time come from the last event for the role, not a verdict across tasks. With no events all three counts are `0` and both last fields are `null`; do not infer `skipped`.

```ts
interface AgentActivity {
  agent: AgentName;
  events: number;
  failedEvents: number;
  retryEvents: number;
  lastStatus: ExecutionStatus | null;
  lastAt: Utc | null;
}
interface AgentsResponse { workflowRunId: RunId; agents: AgentActivity[] }
```

**Example 200 — AgentsResponse** (`GET /api/runs/demo-2/agents` before verification)

```json
{
  "workflowRunId": "demo-2",
  "agents": [
    {"agent":"repository-scanner","events":2,"failedEvents":0,"retryEvents":0,"lastStatus":"succeeded","lastAt":"2026-01-05T00:02:01.000Z"},
    {"agent":"task-planner","events":2,"failedEvents":0,"retryEvents":0,"lastStatus":"succeeded","lastAt":"2026-01-05T00:02:02.000Z"},
    {"agent":"code-repair","events":2,"failedEvents":0,"retryEvents":0,"lastStatus":"succeeded","lastAt":"2026-01-05T00:02:04.000Z"},
    {"agent":"quality-verifier","events":0,"failedEvents":0,"retryEvents":0,"lastStatus":null,"lastAt":null},
    {"agent":"morning-report-generator","events":0,"failedEvents":0,"retryEvents":0,"lastStatus":null,"lastAt":null}
  ]
}
```

## 7. GET /api/runs/:runId/tasks

Required `runId`; no query. Return `checkpoint.tasks` in planner order, one current row per task. An empty list means no tasks recorded yet, not necessarily a completed empty plan. Exclusions are not tasks. `status` and `error` are the saved task fields, not inferred from an agent event. Missing task error → `null`. `retryCount` must not exceed `maxRetries`.

```ts
type CheckName = "identity" | "file-scope" | "base-snapshot" | "patch-integrity" | "expected-change"
  | "formatting" | "typescript" | "automated-tests" | "regression" | "sonarqube";
type OutcomeStatus = "succeeded" | "failed";
interface TaskView extends Attempt {
  issue: {
    issueId: UUID;
    severity: "low" | "medium" | "high" | "critical";
    filePath: string | null;
    line: number | null;
    detectedAt: Utc;
  };
  objective: string | null;
  status: ExecutionStatus;
  maxRetries: number;
  createdAt: Utc;
  updatedAt: Utc;
  error: Problem | null;
  repairStatus: OutcomeStatus | null;
  verification: {
    status: OutcomeStatus;
    checks: { name: CheckName; status: "passed" | "failed" | "skipped" }[];
  } | null;
}
interface TasksResponse { workflowRunId: RunId; tasks: TaskView[] }
```

- Show only a safe repository-relative task location accepted by [repair path policy](../src/agents/code-repair/workspace.ts). `line` is one-based, `null` when absent or the path is withheld. Unsafe path → `filePath: null`. Allow only [planner-defined objectives](../src/agents/task-planner/policy.ts); otherwise `null`. No issue description, code, diff, diagnostic details, file URLs or filesystem reads of the indicated file.
- `repairStatus` and `verification` select `outcome.status` and the verifier's ordered check results for the **current attempt only**. A missing result is `null`; an empty recorded check list is `[]`. Collapse identical replays, reject conflicting results for the same operation and attempt rather than selecting a winner. Never treat `skipped` as `passed` or infer report verification from these fields.

**Example 200 — TasksResponse** (`GET /api/runs/blocked/tasks` with no workspace grant)

```json
{
  "workflowRunId": "blocked",
  "tasks": [{
    "taskId": "10000000-0000-8000-8000-000000000003", "retryCount": 0, "maxRetries": 2,
    "issue": {
      "issueId": "20000000-0000-8000-8000-000000000001", "severity": "low",
      "filePath": "value.ts", "line": 1, "detectedAt": "2026-01-05T00:00:00.000Z"
    },
    "objective": "Remove redundant empty TypeScript statement", "status": "waiting",
    "createdAt": "2026-01-05T00:03:00.000Z", "updatedAt": "2026-01-05T00:03:03.000Z",
    "error": {"code":"AUTHORIZATION_REQUIRED","retryable":false},
    "repairStatus": null, "verification": null
  }]
}
```

## 8. GET /api/runs/:runId/events

Required `runId`; optional `limit`, `cursor`. This is the `AgentExecutionEvent` timeline, **not** the operational `events.jsonl` log. Use [readCheckpoint](../src/agents/morning-report/checkpoint.ts) on the saved application checkpoint: verify run/trace and attempt identity, collapse identical replays by `eventId`, reject conflicting duplicates, then page the ordered timeline. Never concatenate the two sources. Omit event messages and trace internals. A missing event error is `null`.

```ts
interface EventView {
  eventId: UUID;
  timestamp: Utc;
  step: AgentStep;
  status: ExecutionStatus;
  error: Problem | null;
}
interface EventsResponse { workflowRunId: RunId; items: EventView[]; nextCursor: UUID | null }
```

**Example 200 — EventsResponse** (`GET /api/runs/demo-2/events?limit=1`)

```json
{
  "workflowRunId": "demo-2",
  "items": [{
    "eventId": "30000000-0000-4000-8000-000000000001", "timestamp": "2026-01-05T00:02:00.100Z",
    "step": {"agent":"repository-scanner"}, "status": "running", "error": null
  }],
  "nextCursor": "30000000-0000-4000-8000-000000000001"
}
```

## 9. GET /api/runs/:runId/recovery

Required `runId`; no query. Return application checkpoint metadata and observed recovery only. `checkpointAt` is `checkpoint.createdAt`, not a file modification time. `phase` is not the native Omega phase or run status: for example, a finalized partial run can have `phase: "waiting"` and no next step. `nextStep: null` means no further application step recorded, **not** that a send has completed.

```ts
interface RecoveryResponse {
  workflowRunId: RunId;
  phase: "after_superstep" | "waiting" | "failed" | "finished";
  checkpointAt: Utc;
  nextStep: AgentStep | null;
  workflowResumedAt: Utc[];
  recovery: {
    recovered: { taskId: UUID; failedAttempt: number; verifiedAttempt: number }[];
    resumptions: { agent: AgentName; timestamp: Utc; taskId: UUID | null }[];
  } | null;
}
```

- `workflowResumedAt` selects `at` for each `workflow.resumed` in `state.logs`, in recorded order. This records host resume entries, not successful recoveries. It is available even before a report.
- `recovery` is `null` until Agent 5 produces its dashboard. Preserve its arrays: `recovered` means an earlier failure followed by a verified later attempt (zero-based retry indexes); `resumptions` means an observed waiting-to-running transition for a step (`taskId: null` for run-level steps). Neither is a substitute for host restarts. No `canResume`, crash diagnosis or recovery action is implied.

**Example 200 — RecoveryResponse** (`GET /api/runs/demo-1/recovery` after a host resume without a repair retry)

```json
{
  "workflowRunId": "demo-1", "phase": "finished", "checkpointAt": "2026-01-05T00:01:00.000Z",
  "nextStep": null, "workflowResumedAt": ["2026-01-05T00:00:50.000Z"],
  "recovery": {"recovered":[],"resumptions":[]}
}
```

## 10. GET /api/runs/:runId/email-status

Required `runId`; no query. Validate the run first. Combine `state.delivery` with the read-only **digest** lookup for that logical ID, never test records. This endpoint does not load SMTP settings, verify credentials, claim a send or retry it. A missing digest for an existing run is a **200**, not a missing run.

```ts
type DigestRecord =
  | { status: "not_found"; attempts: null; updatedAt: null }
  | { status: "uncertain"; attempts: null; updatedAt: null }
  | { status: "in_progress" | "accepted" | "partial" | "failed" | "uncertain";
      attempts: 0 | 1 | 2 | 3; updatedAt: Utc };
interface EmailStatusResponse {
  workflowRunId: RunId;
  delivery: WorkflowDelivery;
  digest: DigestRecord;
}
```

| Evidence | Meaning |
| --- | --- |
| `delivery` | `disabled` no active send capability or skipped; `pending` awaiting dispatch; `sending` dispatch started; `sent` callback resolved; `failed` callback rejected; `uncertain` interrupted or ambiguous. These are workflow receipts only. |
| `digest.status = not_found` | No claim found. The lookup's sentinel zero is **not** evidence of zero attempts. Both metadata fields are `null`. |
| `in_progress` | Claim active in the reading process. A real claim can record `attempts: 0` before the first submission. |
| `accepted` / `partial` | SMTP accepted all / some recipients. Neither proves inbox delivery. |
| `failed` | Recorded definite failure. No dashboard resend. |
| `uncertain` | Acceptance unknown. A different process observing an unfinished claim gets this status **with** recorded attempts/time. An unreadable record gives this status **without** reliable metadata: both fields `null`, not the lookup's placeholder `0`. |

Keep the two states visible even if they disagree. Checkpoint and digest writes are not one transaction. `updatedAt` is a record update, not an inbox timestamp. Never expose recipient information, transport responses, draft content, configuration or provider diagnostics.

**Example 200 — EmailStatusResponse** (`GET /api/runs/demo-1/email-status`)

```json
{
  "workflowRunId": "demo-1", "delivery": "disabled",
  "digest": {"status":"not_found","attempts":null,"updatedAt":null}
}
```

**Example 200 — EmailStatusResponse** (illustrative interrupted handoff; acceptance later recorded)

```json
{
  "workflowRunId": "mail-1", "delivery": "uncertain",
  "digest": {"status":"accepted","attempts":1,"updatedAt":"2026-01-05T00:01:01.000Z"}
}
```

## Storage assessment: what can be served today

Use the [workflow store](../src/workflow/store.ts), not the starter echo graph. A private `runs/<id>/checkpoint.json` contains `{digest, state}`. The authoritative `RunState` v1 includes the application `checkpoint`, potentially native Omega state, logs and optional report channels. Read **one validated snapshot per run per request**. The digest detects corruption, not a hostile writer. Only trusted local roots are supported.

| Route | Evidence available | Missing information or constraint |
| --- | --- | --- |
| Health | HTTP process clock | No persisted service readiness; no dependency probes proposed. |
| Runs | Direct run directories, `checkpoint.run`, state and optional dashboard metrics | No history index or snapshot token. Enumerate with bounded concurrency. |
| Latest | Same collection and `run.startedAt` | No latest pointer; use the same deterministic sort. |
| Run detail | `checkpoint.run`, `nextStep`, `branch`, `mode`, `stage`, `status`, `delivery`, optional `endedAt` | No heartbeat. `inspectWorkflow` alone is insufficient: `statusOf` defaults missing `verified` to zero and `checks` counts verification records, not individual checks. |
| Report | `state.channels.dashboard.report` and `.metrics` | Only after report generation. No trustworthy quality score, coverage trend, percentage complete or applied-fix count. |
| Agents | Five stage mappings and `checkpoint.events` | No event means no observed status; report-time `activity` can omit the reporter. |
| Tasks | `checkpoint.tasks`, `repairs`, `verifications` | No grant details or authorization implied. Temporary scanner evidence is removed after planning; do not promise raw analysis or rule data. |
| Events | `checkpoint.events` with UUIDs | No live stream or stable event IDs on operational log rows. Pending in-memory events are not visible. |
| Recovery | `checkpoint` metadata, `state.logs`, `channels.dashboard.recovery` | No reliable liveness, crash reason, artifact validity or permission to resume from a read. |
| Email status | Workflow receipt and separate [digest record](../src/integrations/email/records.ts) | No inbox confirmation, per-recipient record or durable history of every pre-claim decision. |

`dashboard.json` (report plus workflow fields), `events.jsonl` (operational `RunLog` rows) and final `evidence.json` (limited review summary) are replaceable views. They can lag or be missing after a crash. Never serve them as files, repair them on GET or fall back to them when validation fails. Ignore schedule-only directories (`schedule.json`), temporary files, writer locks and patch files. No published checkpoint means no visible run. A not-yet-created `runs/` root means empty history. An unsafe or unreadable root, or an existing but corrupt/incompatible checkpoint, fails the affected read with 503; history/latest must not silently rank around a corrupt candidate.

The private email store defaults to `.omega/email/`, separate from the workflow's configurable runs root. Its `digest-<sha256(workflowRunId)>.json` contains status, attempts, update time and possibly a fixed code. The `test-` namespace is unrelated. A custom run root does not automatically change the email root: scope both stores together and keep logical IDs unique across runs sharing a claim store.

## Email integration assessment and proposal (server only)

The [orchestrator](../src/workflow/orchestrator.ts) already persists Agent 5's channels before [dispatch outside the graph](../src/workflow/reporting.ts). The [workflow callback](../src/workflow/types.ts) is optional. The [SMTP integration](../src/integrations/email/README.md) exists, but the current workflow CLI does not supply it. These are the **existing** signatures, not browser types:

```ts
import type { RunContext, WorkflowCheckpoint } from "../src/types.js";
import type { EmailDraft, ReportChannels } from "../src/agents/morning-report/index.js";

type OnReport = (channels: ReportChannels) => void | Promise<void>;
type DeliverEmail = (draft: EmailDraft, context: {
  readonly deliveryId: string;
  readonly run: RunContext;
  readonly signal: AbortSignal;
}) => Promise<void>;

interface DeliveryInput {
  readonly channels: ReportChannels;
  readonly checkpoint: WorkflowCheckpoint;
  readonly branch?: string;
  readonly completedAt?: string;
  readonly authorized: boolean;
}
interface DeliveryResult {
  readonly workflowRunId: string;
  readonly status: "in_progress" | "accepted" | "partial" | "failed" | "uncertain"
    | "disabled" | "not_authorized" | "invalid" | "duplicate";
  readonly attempts: number;
  readonly code?: string;
}
declare function deliverMorningReport(input: DeliveryInput): Promise<DeliveryResult>;
```

**Why direct assignment is wrong.** `onReport` receives `{dashboard, email}`; the generator returns only `MorningReport`. The existing `deliverEmail` receives only a cloned draft (`subject`, `html`, `text`) plus context, not the dashboard or checkpoint. Its `deliveryId` is `${run.workflowRunId}:morning`. The sender [returns a result](../src/integrations/email/delivery.ts) even for many failures. Awaiting it and discarding that result would incorrectly mark those failures `sent`.

**Current state machine.** A callback at initialization means `pending`, otherwise `disabled`. Missing channels/callback or prior cancellation skips a pending delivery as `disabled`. The workflow durably saves `sending` before calling out. Resolution means `sent`; rejection means `failed` unless aborted, then `uncertain`. Resume from `sending` means `uncertain`, not a second send. Finalization writes `endedAt` **after** dispatch. SMTP failure does not change verification or workflow success.

**Proposed connection after approval:**

1. Keep `onReport` capture-only and scoped to one run. Keep the existing durability barrier. At the trusted workflow dispatch boundary, supply a result-aware adapter with private copies of `state.channels`, the same application `state.checkpoint` used for generation and `state.branch`. Preserve the legacy void callback for other hosts; select one dispatch path, never both. Do not reconstruct a report from HTML or the REST DTO. Verify run, checkpoint identity, draft and logical delivery ID; retain the [digest consistency checks](../src/integrations/email/digest.ts). Omit `completedAt` here: no recorded end time exists yet.
2. Only the trusted host may load mail configuration and approve the final digest for this run and the configured recipients, including a failed run if covered by approval. Require explicit enablement (`EMAIL_ENABLED=true`), valid settings and `authorized: true` from that independent decision. A repair grant, model output, stored report or React request cannot grant it. Default to no send; never take recipients or content from HTTP.
3. Pass the validated inputs to `deliverMorningReport` once. Use `channels.dashboard.report.run.workflowRunId` for the persistent digest claim, **not** the suffixed callback ID, timestamp or Omega runtime ID. Share the same private claim root between sender and reader. Read via `readDeliveryStatus(runId, "digest", root)`; never read test claims as real sends.
4. Handle the result explicitly **before** deciding the workflow receipt. Proposed mapping: `accepted` or `duplicate` (previously accepted) → `sent`; `disabled` or `not_authorized` → `disabled`; `invalid` or `failed` → `failed`; `partial`, `in_progress` or `uncertain` → `uncertain`. Retain the separate digest evidence. The current void contract alone cannot express this mapping. `disabled`, `not_authorized` and `invalid` create no claim; `duplicate` does not overwrite `accepted`. Do not synthesize these transient results from a missing record.
5. Check cancellation before dispatch. `DeliveryInput` has no caller signal; the workflow deadline can stop waiting without cancelling SMTP. Treat an interrupted handoff as uncertain and inspect the claim. Only the existing sender may retry proven setup failures or temporary rejections (at most three attempts, 500 ms then 1 s backoff). Never automatically resend or clear a claim after interruption, partial acceptance or uncertainty. Reconcile privately; no exactly-once or inbox guarantee.

## Backend implementation plan — not part of this change

**Dependencies:** no new packages proposed. Use Node 24 `node:http`, URL parsing, `node:fs/promises`, `node:path` and `node:crypto`; existing `@future-agi/omega-core` schema validation, TypeScript strict NodeNext ESM, `tsx`, `node:test` and `node:assert/strict`. Nodemailer stays in the existing server-side sender only. No web framework, database, new scheduler, browser SDK or frontend changes required.

| Proposed location under `src/server/` | Responsibility |
| --- | --- |
| `server.ts`, `main.ts` | Injectable HTTP server factory; explicit loopback listener only in the entry point, request limits and shutdown. No listener or jobs on import. |
| `routes.ts`, `handlers/` | Exact GET routing, static `latest` before ID matching, request validation, preflight and JSON responses. No generic file route. |
| `readers/runs.ts`, `readers/email.ts` | Safe discovery, bounded validated reads, checkpoint version/digest/identity checks, digest-only status lookup. No writer lock or directory creation. |
| `services/` | Run selection, pagination and allowlisted report, activity, task, event, recovery and email projections. No agent execution. |
| `contracts.ts`, `validation.ts`, `errors.ts` | Wire types and closed response schemas, status/UUID/time/count and cross-field checks, fixed error mapping. Validate before writing headers. |
| `tests/*.test.ts` | Offline fixture, projection, storage, security and HTTP contract tests. |

**Security boundaries**

- Bind to `127.0.0.1` or `::1`, never a wildcard. Validate `Host` against configured localhost/loopback names and port, not forwarded headers. If `Origin` is present, require exactly `http://localhost:5173`; reject `null` and all other origins. Set `Vary: Origin`, grant that origin only, no credential sharing. Allow only GET; answer valid GET preflights with `204` and no body. No-origin local clients remain possible: CORS is not authentication. Do not expose this design on a shared network.
- Use fixed, trusted private storage roots, never request-supplied paths. Validate the raw target, ID and resolved containment; reject symlinks, junctions, non-regular or multiply linked files and escapes. Check the opened file and bound read sizes. Only fixed checkpoint and hashed digest filenames are eligible. Apply the same safety checks to the email reader: its current hash-based lookup alone does not check links. Reject unsafe storage with 503 before following a link.
- Reuse the [store's read checks](../src/workflow/store.ts) and `readCheckpoint`, not `withRun`, `save`, `writeViews` or artifact recovery. Validate extra `RunState` fields, report identity/metrics, digest metadata and each public projection separately. Require matching IDs and safe repository, branch and SHA formats. Reject credential-like data. Return explicit fields only, never spread private objects into responses.
- Exclude raw checkpoints, native Omega state, source, scanner descriptions, repair artifacts and references, check details, raw logs, traces, email drafts, SMTP settings, addresses, tokens, secrets and stacks from responses and diagnostics. Render permitted strings as text, not HTML. No weakening of required checks, SonarQube or sandbox policy.

**Test and rollout order after contract approval**

1. Build readers and projection tests with private temporary roots, cleanup, synthetic fixtures and injected clocks. Mirror the [workflow](../src/workflow/tests/workflow.test.ts), [recovery](../src/workflow/tests/recovery.test.ts) and [report](../src/agents/morning-report/tests/agent.test.ts) suites. Cover empty, partial, failed and cancelled runs, pre-report vs zero, missing views, bad digests, duplicate and tied events, stale cursors, and resume vs retry.
2. Test handlers on an ephemeral loopback port. Verify all ten routes against the examples and error shapes, path attacks, CORS/Host, redaction and unchanged files after GET.
3. Test the workflow adapter separately with [fake mail transports](../src/integrations/email/tests/delivery.test.ts), including denied approval, partial/duplicate/late outcomes and restart without resending. No external calls.
4. Run `npm.cmd run typecheck` and `npm.cmd test` after implementation. Keep release proof gates separate. No implementation or live send is authorized by this proposal.
