# Reporting API

Use Node 24 from the repository root. The [API contract](../../docs/api-contract.md) defines the ten read-only routes and response shapes. Starting the server does **not** start Omega, schedule a shift, load `.env`, check SonarQube or enable email delivery.

## Windows PowerShell

In terminal 1, start the server. Leave it running while inspecting reports:

```powershell
npm.cmd run server
```

In terminal 2:

```powershell
$api = 'http://localhost:3001/api'
Invoke-RestMethod "$api/health"
$page = Invoke-RestMethod "$api/runs?limit=20"
$page | ConvertTo-Json -Depth 10
if ($page.nextCursor) {
    Invoke-RestMethod "$api/runs?limit=20&cursor=$($page.nextCursor)" | ConvertTo-Json -Depth 10
}
```

An empty `items` array is normal before the first published checkpoint. With at least one run, pin the most recently started run (or substitute a `workflowRunId` from the list). The special token `~latest` addresses a stored ID literally named `latest`.

```powershell
$runId = (Invoke-RestMethod "$api/runs/latest").workflowRunId
$token = if ($runId -ceq 'latest') { '~latest' } else { $runId }
$run = "$api/runs/$token"
Invoke-RestMethod $run | ConvertTo-Json -Depth 10
Invoke-RestMethod "$run/report" | ConvertTo-Json -Depth 10
Invoke-RestMethod "$run/agents" | ConvertTo-Json -Depth 10
Invoke-RestMethod "$run/tasks" | ConvertTo-Json -Depth 10
Invoke-RestMethod "$run/events?limit=50" | ConvertTo-Json -Depth 10
Invoke-RestMethod "$run/recovery" | ConvertTo-Json -Depth 10
Invoke-RestMethod "$run/email-status" | ConvertTo-Json -Depth 10
```

Press **Ctrl+C** in terminal 1 to stop the backend. A 409 `REPORT_NOT_READY` means the report is not yet published; the other routes still work. For a 409 `STALE_CURSOR`, restart that collection without a cursor. A 503 means the evidence could not be read safely. Never replace missing counts with zero or treat a recorded `running` state as a heartbeat.

## Configuration and scope

Set process environment variables in terminal 1 **before** starting. For example, if port 3001 is occupied, set `$env:REPORTING_PORT = '3002'` and change the client base URL to match. There is no silent fallback.

| Variable | Default | Scope |
| --- | --- | --- |
| `REPORTING_HOST` | `127.0.0.1` | `127.0.0.1` or `::1` only. |
| `REPORTING_PORT` | `3001` | Integer 1–65535. |
| `REPORTING_RUNS_ROOT` | `runs` | Trusted local workflow root; relative to the server working directory. |
| `REPORTING_EMAIL_ROOT` | `.omega/email` in this checkout | Trusted digest claim root. Match the workflow sender, not the test namespace. |

The root settings change readers only. Keep these stores private and paired. Use real directories, not links, and unique logical run IDs. The API reads at most 32 MiB per checkpoint and 16 KiB per digest record. It validates each publication, not a multi-page snapshot. History and latest scan all candidates, so an invalid checkpoint can block those collections. Reads never repair views or acquire a workflow writer lock.

Only `http://localhost:5173` is allowed as a browser origin. CORS is **not** authentication: other local processes can read the API. Do not forward the port or expose it on a shared network. The workflow and digest receipts are separate: `accepted` is SMTP acceptance, not inbox delivery. See [workflow authorization](../workflow/README.md) and [SMTP recovery](../integrations/email/README.md).
