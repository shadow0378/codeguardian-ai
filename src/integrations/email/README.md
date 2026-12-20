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

`email:preview` builds a new **offline synthetic fixture**. Its labeled HTML and plain text are saved as `.omega/email/preview.html` and `.omega/email/preview.txt`. It is not evidence from a selected dashboard run. The standalone test also generates a fresh fixture, not an existing report.

### Preview a saved workflow (offline, no SMTP)

```powershell
$runId = Read-Host 'Logical workflow run ID'
npm.cmd run email:preview -- --run-id $runId
if ($LASTEXITCODE -ne 0) { throw 'Preview failed. Do not use an earlier preview.' }
Start-Process -FilePath ".\.omega\email\preview-$runId.html"
notepad.exe ".\.omega\email\preview-$runId.txt"
```

Select the exact `workflowRunId` from the dashboard, **not** an Omega ID, path, checkpoint ID or `:morning` callback ID. This command reads only the trusted `runs/<id>/checkpoint.json` publication from the repository root. It verifies the saved run, report, metrics and draft against the checkpoint. Missing, unsafe, incomplete or inconsistent evidence fails without falling back to synthetic data. It does not run the agents, resume work, write history, alter receipts or create delivery claims.

Both formats identify the evidence as a saved offline/synthetic or live workflow. Even for a saved live workflow, preview is local only. Compare the run ID, generated time, findings, verified and unresolved counts with the same dashboard run. The briefing uses elapsed time to checkpoint, as at dispatch. A saved preview does not load `.env` or insert a current `DASHBOARD_URL` into historical evidence. Treat previews as private report content. Repeating a successful preview replaces the two local files for that ID. Previewing never submits mail. The returned `previewId` identifies the exact checkpoint and composed message for a separate operator decision.

### Offline SMTP preflight

Configure locally, never in a tracked file or a shell command containing a secret. `validate`, fixture preview, `verify`, `test` and `send-report` load `.env` from the working directory if present (existing process environment wins). Status and saved preview do not. Use a fresh PowerShell session without unexpected environment overrides:

```powershell
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
notepad.exe .env
```

Leave `EMAIL_ENABLED=false` initially. Set `SMTP_HOST` to a DNS hostname, `SMTP_PORT` and `SMTP_SECURE` to `465`/`true` (implicit TLS) or `587`/`false` (required STARTTLS). Both enforce TLS 1.2+ with certificate validation and authentication using `SMTP_USER` and `SMTP_PASSWORD`. `EMAIL_FROM` is one bare mailbox; `EMAIL_TO` is a comma-separated list of bare ASCII mailboxes, delivered as blind copies. `DASHBOARD_URL` is optional: use only a trusted, public HTTPS link to the report, never credentials, signed links or tokens. Keep the local file private. Never use `VITE_` prefixes, print environment values, or put secrets in workflow data.

For an eligible Gmail account with 2-Step Verification and a separately authorized app password, use `smtp.gmail.com` and the full Gmail address for both username and sender. Replace placeholders privately; do not use the normal account password.

```dotenv
EMAIL_ENABLED=false
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<AUTHORIZED_GMAIL_ADDRESS>
SMTP_PASSWORD=<AUTHORIZED_APP_PASSWORD>
EMAIL_FROM=<AUTHORIZED_GMAIL_ADDRESS>
EMAIL_TO=<ONE_APPROVED_TEST_MAILBOX>
DASHBOARD_URL=
```

```powershell
node --import tsx src/integrations/email/cli.ts validate
```

This parses the settings without DNS, SMTP, authentication, sending or delivery records. Success (exit 0) reports `valid`, `deliveryEnabled` and the distinct `recipientCount`, never the supplied values. Missing, empty or `false` enablement means disabled; only `true` enables sending. Invalid settings return a fixed code and field guidance (exit 1). Correct the indicated settings privately and recheck. For the first test require `deliveryEnabled: false` and `recipientCount: 1`. Validation cannot establish credential validity, account eligibility or sender authorization.

### Live operator commands — separate approvals required

**Authentication approval only:** verify validates the settings and connects/authenticates, even while delivery is disabled. It never submits a message or proves the server will accept mail for a particular mailbox.

```powershell
npm.cmd run email:verify
```

**One delivery approval:** only after `verified`, independently approve the sender, **single** configured recipient, fixture and stable non-secret test ID. Check the test claim first (offline):

```powershell
npm.cmd run email:status -- --test --run-id test-001
```

Proceed only for `not_found` in the correct persistent store. In a fresh session with the same approved configuration and `EMAIL_ENABLED=false` in `.env`, the next block temporarily enables **one real test email** labeled as an offline fixture. The final status check is offline. Do not change IDs or delete claims to force another submission.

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

### Controlled delivery of a finalized live report

Use the same trusted checkout, `runs/` and `.omega/email/` as the original workflow. Only a **live**, finalized report with an original `disabled` receipt is eligible. Offline runs remain preview-only. A completed partial workflow is eligible: review its status, exclusions, unresolved tasks and verified candidates separately. The excluded count covers distinct findings withheld from planning with no task, not duplicate decisions for an existing task. No candidate is claimed to be applied.

**Offline review** (no SMTP, no `.env` loading):

```powershell
$runId = Read-Host 'Logical workflow run ID'
node --import tsx src/workflow/cli.ts status $runId
if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect run.' }
$review = node --import tsx src/integrations/email/cli.ts preview --run-id $runId | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $review.status -ne 'preview' -or -not $review.previewId) { throw 'Preview failed.' }
Start-Process -FilePath $review.path
notepad.exe $review.textPath
npm.cmd run email:status -- --run-id $runId
```

Check `mode: live`, `stage: done`, a recorded `endedAt`, `delivery: disabled`, and `not_found` in the correct digest store. Review both formats and obtain authorization for this report and exactly one configured `EMAIL_TO`. The preview-only banner is not sent. This path re-renders the validated checkpoint, never reads HTML back from the preview files, and omits the current `DASHBOARD_URL`. A changed checkpoint or rendered message requires a fresh review. The preview ID is a content check, not a grant.

**Live send — separate explicit approval required.** Keep `.env` disabled and use a private, fresh PowerShell session with no existing approval overrides. Enter the independently approved bare mailbox exactly as configured, not a list. `EMAIL_APPROVED_RECIPIENT` is read from the operator process **before** `.env` is loaded; do not persist it in any file. Do not pass a mailbox or credentials in CLI arguments.

```powershell
try {
    $env:EMAIL_APPROVED_RECIPIENT = Read-Host 'Approved recipient for this reviewed report'
    $env:EMAIL_ENABLED = 'true'
    node --import tsx src/integrations/email/cli.ts send-report --run-id $runId --confirm-send $review.previewId
} finally {
    Remove-Item Env:EMAIL_ENABLED, Env:EMAIL_APPROVED_RECIPIENT -ErrorAction SilentlyContinue
}
npm.cmd run email:status -- --run-id $runId
```

After submission inspect status, **do not rerun the send command**. The existing `digest` claim is shared with workflow delivery, not the test namespace. A prior workflow handoff blocks delivery even if its claim is missing. A prior accepted digest returns `duplicate`; other existing claims also block submission. `accepted` is not inbox confirmation. The API continues to show the original workflow receipt (for example `disabled`) alongside the independent `digest.status` (for example `accepted`). Never edit workflow history or clear a claim to make those fields agree.

## Existing workflow integration and trusted host usage

The [workflow CLI](../../workflow/README.md#email-authorization) already dispatches approved live digests after durable publication. Do not add a second sender. Test records never appear on the dashboard, which reads only the digest claim for the logical workflow run. The following is the equivalent boundary for a separate trusted host, not a standalone operator send command.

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
