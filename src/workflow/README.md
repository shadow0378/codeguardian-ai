# CodeGuardian night shift

Use the repository's Node 24 and `tsx` from the checkout root. The workflow uses the public Omega 1.5.0
`AgentWorkflowRunner` with one tool per stage and one serial, bounded repair/verification loop. The tools
call the existing agents. They return small routing receipts to Omega, not patches or credentials. This
does not replace the project's portable `omega.agent.json` or its original `echo` starter workflow.

## PowerShell

```powershell
node --import tsx src/workflow/cli.ts offline

# Exit 75 is intentional: the process stops after the repair checkpoint, before verification.
$id = node --import tsx src/workflow/cli.ts interrupt
if ($LASTEXITCODE -ne 75) { throw 'The interruption point was not reached.' }
node --import tsx src/workflow/cli.ts status $id
node --import tsx src/workflow/cli.ts resume $id
node --import tsx src/workflow/cli.ts status $id
```

`offline` and `interrupt` use only a named synthetic TypeScript snapshot and a fixture HTTP transport.
Time, events, diff creation and verification are real. Neither demo is needed to check configuration.

### Check SonarQube configuration offline

The scanner and the live workflow shown below read the backend **process environment**. They do not
load `.env` automatically. Never put credentials in CLI arguments, the frontend or the tracked template.
The client trims surrounding whitespace from all three required values.

| Variable | Expected format |
| --- | --- |
| `SONAR_TOKEN` | Nonempty token with no internal whitespace. For live reads, use a short-lived token with project Browse access. |
| `SONAR_PROJECT_KEY` | Project key: ASCII letters, digits, `_`, `.`, `:` or `-`. |
| `SONAR_ORGANIZATION` | Organization key: ASCII letters, digits, `_`, `.` or `-` (no colon). |

Try this in a disposable PowerShell session from the repository root, then close that session. The
examples are deliberately fake. With a privately configured environment, run just the `node` command.

```powershell
$env:SONAR_TOKEN = 'offline-placeholder'
$env:SONAR_PROJECT_KEY = 'example_project'
$env:SONAR_ORGANIZATION = 'example-org'
node --import tsx src/agents/repository-scanner/cli.ts --check-config
```

`--check-config` takes no other arguments. Exit 0 means the formats are valid; exit 1 reports missing
or malformed settings by name, without their values. It makes no requests and starts no scan, workflow
or repair. It cannot establish authentication, permissions, project identity, region or analysis state.

### Later, after approval: read the existing `main` analysis

Confirm manually that `origin` is `shadow0378/codeguardian-ai`, the organization and project keys below
match Project Information, and the project is hosted in the EU (`https://sonarcloud.io`, the only
supported origin). Confirm a completed **branch** analysis for `main`; the scanner does not start an
analysis, fall back to another branch or query pull requests. Use the exact branch name and independently
resolve its expected full Git SHA (40 or 64 hex digits; this repository uses 40). Both the Git lookup
and the scan below require network access. Keep the terminal private: stderr includes finding evidence.

```powershell
$remote = git ls-remote --exit-code --heads origin refs/heads/main
if ($LASTEXITCODE -ne 0 -or $remote -notmatch '^([0-9a-f]{40})\s+refs/heads/main$') { throw 'Cannot resolve main.' }
$sha = $Matches[1]
$env:SONAR_ORGANIZATION = 'shadow0378'
$env:SONAR_PROJECT_KEY = 'shadow0378_codeguardian-ai'
$secret = Read-Host 'SonarQube Cloud token' -AsSecureString
try {
    $env:SONAR_TOKEN = [System.Net.NetworkCredential]::new('', $secret).Password
    node --import tsx src/agents/repository-scanner/cli.ts --check-config
    if ($LASTEXITCODE -ne 0) { throw 'Invalid SonarQube configuration.' }
    node --import tsx src/agents/repository-scanner/cli.ts main $sha
} finally {
    Remove-Item Env:SONAR_TOKEN -ErrorAction SilentlyContinue
    $secret.Dispose()
}
```

The standalone scanner returns JSON on stdout and does not persist a workflow. Exit 0 means a verified
revision, including a scan with zero findings. Exit 2 means a missing analysis SHA: findings remain
unverified and are withheld from repair. Exit 1 includes a stale SHA or other scan failure.

### Later, with separate approval: persist a read-only live workflow

Use a private, non-synchronized checkout for the CLI's `runs/` directory, or use the trusted host's
`root` option below. The CLI has no storage override. After reviewing the standalone result, repeat
the live procedure above, replacing **only** the final scanner command inside `try` with:

```powershell
node --import tsx src/workflow/cli.ts live shadow0378/codeguardian-ai main $sha
```

This reads SonarQube again and persists the report under the printed logical run ID. The command grants
neither repair nor email delivery. Unsupported findings or eligible tasks waiting for independent
repair authorization can produce a partial report. A branch scan cannot verify a candidate patch.

Use `status <run-id>` and `resume <run-id>` for an interrupted live run too. Re-supply the same environment
if the scan itself was interrupted. Never substitute the analyzed SHA for the expected SHA. The CLI does
not start an analysis, read a working tree for repair authority, apply a candidate, or use a hosted LLM.
Exit 0 means success (or successful status inspection); 2 means partial; 1 means failed, cancelled or
invalid invocation. Ctrl+C requests cancellation and a final report; `resume` does not reopen a finalized run.

## Trusted host integration

- `startWorkflow(target, options, id?)` and `resumeWorkflow(id, options)` accept the same mode and host
  capabilities. Use a stable run ID for idempotent submission. `inspectWorkflow(id, root?)` is read-only.
  The CLI uses `runs/`. Provide `root` on a private local volume outside any synchronized folder for
  sensitive projects. Use the programmatic API for custom offline fixtures and grants, including resume.
- `mode: "live"` uses the existing real SonarQube HTTP client, never a fixture. The scanner's local model
  selects its single read tool. The planner normally uses the deterministic Omega ranker. For approved
  hosted inference, pass `plannerProvider: createOpenAIAdaptiveProvider({ id, model, baseUrl, token })`
  from `@future-agi/omega-core`, with an approved endpoint and a host secret callback. Setting only
  `OMEGA_MODEL_API_KEY` does not change the starter or activate hosted calls. Only ordered ranking facts
  are needed; the planner validates the model response. The last three agents are deterministic operations.
- `authorize(input, signal)` must independently check the run, repository, revision, task, attempt, objective
  and path against an external grant. Return the matching `RepairWorkspace` with a trusted base SHA-256,
  trusted tests, and any `requireSonar` policy, or return `undefined`. Reconfirm each attempt and verification
  on resume. Neither scanner access nor checkpoint contents authorize a repair. The offline demo grants
  access only to its own in-memory example. No Windows sandbox policy is relaxed. Use an isolated Docker or
  remote executor for trusted shell tests. A required candidate Sonar check remains blocking if unavailable.

### Email authorization

SMTP is opt-in and independent of repair authority. A trusted host can supply `email: { approve }` to
`startWorkflow` and `resumeWorkflow`. `approve({ run, branch, deliveryId, recipients }, signal)` must
return `true` only for the intended logical run and exact configured recipients, including approval for a
failure report. Do not take approval from a model, a checkpoint or the reporting API. Supply the mail
environment before running. For private storage overrides, pass `email.dependencies.root` and point the
[reporting server](../server/README.md) at the same store. Tests inject an isolated environment and fake
transport through `email.dependencies`. The legacy `deliverEmail(draft, { deliveryId, run, signal })`
capability remains available instead of `email`, never alongside it.

The CLI defaults to **no send**. Only after independent approval and review of the configured recipients,
the operator may append `--approve-email` to `live` or a live `resume` invocation. This flag loads `.env`
(process environment wins) and authorizes that invocation for that recipient list only. It is not allowed
on offline demos. The flag alone is insufficient: `EMAIL_ENABLED=true` and valid [SMTP configuration](../integrations/email/README.md)
are also required. A resume can dispatch only a previously `pending` digest, with renewed approval; it
cannot enable a disabled run or reopen a finalized one. A pending run resumed without the grant skips mail.

Agent 5 captures the report; dispatch starts only after durable publication. The digest claim uses the
logical workflow run ID, not an Omega execution ID. Accepted or previously accepted → `sent`; disabled or
unapproved → `disabled`; invalid or definitely failed → `failed`; partial, interrupted, in progress or
ambiguous → `uncertain`. No automatic replay of `sending` or uncertain receipts. A deadline can stop
waiting before the SMTP operation finishes. Check the separate claim and reconcile with the provider;
never delete a claim to force a retry. Mail failures do not change maintenance results or erase the report.

## Recovery and evidence

Each private `runs/<id>/` contains `checkpoint.json`, `events.jsonl`, `writer.sqlite` (a process-scoped
writer lock), any exact `.patch` files, and after reporting, `dashboard.json`. The checkpoint is the source
of truth. It combines the native Omega checkpoint and the agent evidence, including the original trace,
ordered tasks, retry counts, verification checks and delivery state. A receipt bridges the gap between
finishing an agent and committing its Omega step. Unexpected termination can repeat an **unfinished**
read-only operation. A completed step is not resubmitted. Omega assigns its own new runtime run ID on
resume; the logical run ID remains constant.

The store assumes trusted, exclusive local storage. Checksums detect corruption, not a malicious writer
who can replace both data and digest. Never import a stranger's run. A missing or corrupt patch, invalid
checkpoint or concurrent writer stops recovery. Restore the original private artifacts, never substitute
new diffs. Only the allowlisted `evidence.json` is intended for separate review and possible submission;
review it before copying it outside ignored `/runs/`. Logs and CLI status are operational, not extra
user-facing report channels. Only the dashboard and optional digest are reporting outputs.

## Future unattended use

A host may explicitly call `openShift(target, options, intervalMinutes)` once, then use an external timer
for `tickShift(shiftId, currentTarget, options)`. Supply the current trusted revision each tick. The shift
uses Omega due planning, persists a cursor and active run before dispatch, serializes writers, and resumes
unfinished work. It coalesces missed ticks and does not rerun completed revisions. Cadence is 5–360 minutes
(default 30); no new run starts after six hours. A deadline requests cancellation of work in progress.
No timer, scheduler or overnight job starts on import or from the demo.

References: Future AGI [cookbook 39](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/39-crash-safe-workflow/index.mjs)
and [cookbook 41](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/41-nightly-scheduled-agent/index.mjs).

```powershell
npm run typecheck
node --import tsx --test --test-concurrency=1 src/workflow/tests/workflow.test.ts src/workflow/tests/recovery.test.ts
$tests = Get-ChildItem src -Recurse -Filter '*.test.ts' | ForEach-Object { $_.FullName }
node --import tsx --test --test-concurrency=1 $tests
```
