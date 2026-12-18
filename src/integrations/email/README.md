# CodeGuardian AI · server-side email delivery

Run from the repository root in Windows PowerShell with Node 24 and the project dependencies installed. Use `npm.cmd` even where execution policy prevents running `npm.ps1`. Nodemailer supplies both the SMTP implementation and TypeScript declarations. No browser imports, live accounts or external services are needed for the offline commands.

## Local commands

```powershell
npm.cmd run email:preview
Start-Process .\.omega\email\preview.html
npm.cmd run typecheck
npm.cmd run test:email
npm.cmd test
```

Preview uses the Morning Report offline checkpoint fixture, not a live run. It overwrites only the local ignored HTML preview. The CLI loads `.env` if present (existing process environment wins). Configure locally, never in a tracked file or a shell command containing a secret:

```powershell
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
notepad.exe .env
```

Leave `EMAIL_ENABLED=false` initially. Set `SMTP_HOST` to a DNS hostname, `SMTP_PORT` and `SMTP_SECURE` to `465`/`true` (implicit TLS) or `587`/`false` (required STARTTLS). Both enforce TLS 1.2+ with certificate validation and authentication using `SMTP_USER` and `SMTP_PASSWORD`. `EMAIL_FROM` is one bare mailbox; `EMAIL_TO` is a comma-separated list of bare ASCII mailboxes, delivered as blind copies. `DASHBOARD_URL` is optional: use only a trusted, public HTTPS link to the report, never credentials, signed links or tokens. Keep the local file private. Never use `VITE_` prefixes, print environment values, or put secrets in workflow data.

**Live operator commands** (not part of automated testing): verify validates the settings and connects/authenticates, even while delivery is disabled. It never submits a message or proves the server will accept mail for a particular mailbox.

```powershell
npm.cmd run email:verify
```

Only after approval and checking the **single** configured test recipient, run the following in a fresh PowerShell session. Use a stable, non-secret test ID. The test submits at most once and labels the offline fixture in the subject. Reuse the same ID to check it; changing IDs authorizes a separate message.

```powershell
$env:EMAIL_ENABLED = 'true'
try {
  npm.cmd run email:test -- --confirm-send --run-id test-001
} finally {
  Remove-Item Env:EMAIL_ENABLED -ErrorAction SilentlyContinue
}
npm.cmd run email:status -- --test --run-id test-001
```

For a real workflow run (read-only, no SMTP):

```powershell
$runId = Read-Host 'Workflow run ID'
npm.cmd run email:status -- --run-id $runId
```

## Shreyan: integration after the reporting step

`deliverMorningReport(input: DeliveryInput): Promise<DeliveryResult>` is exported from `src/integrations/email/index.ts`. Load environment variables in the **server process** before calling it. Capture `ReportChannels` from the existing `onReport` callback, which must not send or throw. The Omega tool's JSON return value alone is only `MorningReport`, not the drafts. Keep channels scoped to one run.

```ts
import { createMorningReportGenerator, type ReportChannels } from "./agents/morning-report/index.js";
import { deliverMorningReport } from "./integrations/email/index.js";

// Inside a server-side step with a validated checkpoint and an approval decision:
let channels: ReportChannels | undefined;
const generate = createMorningReportGenerator({ onReport(value) { channels = value; } });
const report = await generate(checkpoint);
// Persist the report first. Do not make dashboard availability depend on SMTP.
if (channels) {
  const delivery = await deliverMorningReport({ channels, checkpoint, authorized: emailApproved });
  // Persist delivery separately from the workflow outcome.
}
```

Pass the **same** `WorkflowCheckpoint` that generated the channels, and `authorized: true` only from a trusted approval/policy decision covering the configured recipients. Never accept approval, recipients or raw HTML from a model. Call once for the intended final digest, including when a workflow failed. The stable tracking key is `channels.dashboard.report.run.workflowRunId`, not the timestamp or checkpoint ID. Optional `branch` and `completedAt` (UTC ISO timestamp) must be recorded run metadata. Without them the briefing marks the branch unavailable and reports elapsed time to checkpoint. Attempt counts use distinct task IDs with recorded repair/verification results; verification attempts are not verified repairs. GitHub links require an explicit GitHub remote; a local slug isn't proof.

`DeliveryResult` contains `workflowRunId`, `status`, `attempts` and an optional sanitized `code`:

- `disabled`, `not_authorized`, `invalid`: no submission or run claim. Correct configuration or input before retrying.
- `accepted`: SMTP accepted all recipients, **not** proof of inbox delivery. `duplicate` means this run was already accepted.
- `in_progress`: active in this process. `partial`: some recipients accepted. `uncertain`: acceptance cannot be established. Do not automatically resend any of these.
- `failed`: definite failure or inability to start delivery. Review the status before intervention. Status lookup additionally returns `not_found` if there is no record.

The ignored `.omega/email` directory holds hashed run keys, state, attempt counts, timestamps and fixed error codes, not addresses, SMTP responses, credentials or message content. Keep it private and persistent. A filesystem-exclusive claim prevents concurrent sends across processes sharing this directory. Atomic updates precede each submission. Up to three digest attempts are allowed only for confirmed setup failures or temporary SMTP rejections, with 500 ms and 1 s backoff. Authentication and permanent rejection stop immediately. Test and digest claims are separate.

An unfinished claim read from a different process (including after a crash), corrupt state or a socket failure after possible acceptance is treated as uncertain. Retain the record, check for an active sender, then reconcile against the SMTP provider's logs before any manual action. Existing claims are never automatically cleared, even on failure or recipient changes. Do not delete records to retry. Independent workspaces/hosts need a shared transactional claim store before scaling out; SMTP alone cannot guarantee exactly-once delivery.
