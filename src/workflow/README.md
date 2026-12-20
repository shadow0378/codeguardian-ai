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

### Phase 7C: reviewed offline revision host

`WorkflowOptions.revisionHost` is an opt-in alternative to `authorize`, not a CLI flag. It accepts **only**
offline S7773 fixtures. There is no fallback to the demo, live mode, a working tree or generic grants.
The host supplies two existing, canonical, exclusive local directories outside the checkout: `options.root`
for new private workflow runs and `revisionHost.objectRoot` for a separate, read-only loose Git object
store. Neither may contain the other. Never point either at a shared directory or original run evidence.
The host is responsible for mapping its independently approved repository to that store and for preventing
concurrent untrusted writers. See [the fixture host](tests/revision-fixture.ts), not a production approver.

1. Configure `RevisionHost` with the exact repository, object root, a nonempty trusted test suite and
   `RevisionPolicy { suiteHash, requireSonar }`. The lowercase SHA-256 names the host's versioned test
   manifest; the trusted registry must change it whenever the tests or their semantics change. JavaScript
   closures cannot be authenticated from a checkpoint. No commands or test functions come from tasks.
2. `approve(request, signal)` returns `undefined` or an explicit `RevisionApproval` for **one** stage.
   Independently review the full `TaskInput`, including repository, full commit, run, task, zero-based
   attempt, objective, issue, path and line. For verification also review the exact `RepairCandidate`.
   Compare against external scope, never just echo the request. Return that scope, the fresh challenge,
   `approved: true`, `expiresAt` (Unix milliseconds, at most 60 seconds ahead), the independently reviewed
   `ScanEvidence`, SHA-256 `baseHash` of original file bytes and the same policy. The scanner comparison
   digest pins the verified branch, revision, analysis time, source key, rule, issue and canonical task.
   Neither a correct digest, an earlier approval nor a successful scan authorizes any operation.
3. Each stage reads only the named commit, its path of trees and one regular `100644` blob, verifying
   Git object headers and SHA-1/SHA-256 IDs plus the approved file SHA-256. No worktree, Git configuration,
   packed/alternate objects, filters, refs, submodules or lazy fetching. Maximum 16 components, 256 KiB per
   compressed/inflated object and 128 KiB of source. Existing path, link, text and sensitive-source rules
   still apply. The workspace is a fresh in-memory file; only the bounded diff is stored in the private
   run. Agent 4 reconstructs the candidate separately and independently checks the exact edit.
4. `scanBindings` and `ArtifactRef.bindingHash` are comparison digests, **not** capabilities. The latter
   also pins attempt, source digest, suite version/count and Sonar requirement. No approval, nonce,
   expiry, test code or host path is checkpointed. After interruption, reattach a fresh host to resume an
   outstanding attempt. Missing host or corrupt patch stops recovery before work; a denied stage follows
   the existing waiting/unresolved path. A completed repair is not rerun to replace a missing artifact.
   Completed workflows are idempotent, not a way to reopen a denied task.

A successful fixture verdict covers one file and the supplied fixture tests only. **No project-wide
regression result or candidate SonarQube analysis is available.** `requireSonar: true` remains blocking.

### Phase 7D handoff for Monish — contract only, not implemented

Supply a trusted host capability to Agent 4, **not** a sixth Omega agent or a tool input. The future call
site is [the verifier](../agents/quality-verifier/agent.ts) after identity, file scope, baseline, patch,
expected edit and formatting checks, before a final verification verdict. The executor owns the approved
repository mapping, immutable project materializer, isolated runner and fixed test manifest. None of these
are request fields. The following is the proposed complete TypeScript boundary:

```ts
import type { ExecutionError, RunContext, TaskAttempt } from "../types.js";
import type { VerificationInput } from "../agents/quality-verifier/index.js";
import type { RevisionPolicy } from "./index.js";

type ProjectRequest = {
  readonly input: VerificationInput; // { run, task, change }; change is the exact RepairCandidate
  readonly patch: string;            // private, validated unified diff, never a shell argument
  readonly baseHash: string;         // SHA-256 of approved blob bytes
  readonly candidateHash: string;    // SHA-256 of Agent 4's independently reconstructed bytes
  readonly bindingHash: string;      // revalidated ArtifactRef.bindingHash
  readonly policy: RevisionPolicy;
};
type ProjectIdentity = Pick<RunContext, "repository" | "baseCommit" | "workflowRunId"> & TaskAttempt &
  Pick<ProjectRequest, "baseHash" | "candidateHash" | "bindingHash"> & {
    readonly filePath: string; readonly patchRef: string; readonly suiteHash: string;
  };
type Measurement = {
  readonly exitCode: number; readonly durationMs: number; readonly failureIds: readonly string[];
};
type Comparison = { readonly baseline: Measurement; readonly candidate: Measurement };
type ProjectResult = ProjectIdentity & (
  | { readonly status: "measured"; readonly typecheck: Comparison; readonly tests: Comparison }
  | { readonly status: "unavailable"; readonly error: ExecutionError }
);
type VerifyProject = (request: ProjectRequest, signal: AbortSignal) => Promise<ProjectResult>;
```

Check all identity fields against the current approved attempt. `patchRef` is `patch:sha256:` plus
SHA-256 of the UTF-8 JSON array `[workflowRunId, taskId, retryCount, baseCommit, baseHash, patch]`.
Independently materialize the same commit twice, apply just the approved diff to one disposable copy,
check both file digests and run identical trusted checks in isolation. Never treat a project checkout,
scan, measurement or prior approval as authority. Return only bounded, sanitized failure IDs, not logs,
source, environment or secrets. A measured pair is evidence, not a pass. Agent 4 must reject mismatched,
missing, malformed, cancelled or timed-out results, nonzero candidate exits and unresolved failures;
distinguish added failures from baseline failures. Map results into existing `VerificationResult.checks`
and `outcome`, preserving mandatory checks and the independent Sonar gate. No automatic retry, promotion,
repository write or new reporting channel follows from this interface.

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
