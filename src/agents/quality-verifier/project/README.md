# Project comparison: offline policy and opt-in synthetic Docker verification

`runMockComparison(target, policy, execute, signal?)` exercises the backend project policy with an injected, trusted fake. It is not an Omega tool, a grant, a structural check, a SonarQube analysis or a production `VerificationResult`. Even an entirely clean comparison is `mock-project-comparison/v1`, `verified: false`, `outcome: "would-pass"`. Never import these records into workflow checkpoints or infer real execution from a JSON field. There is no production promotion API. The separate Docker entry point below does not accept comparison records or an injected executor.

## Inputs and comparison

- Supply the exact repository, full Git revision, logical run, task and retry index, persisted patch reference and SHA-256 digests of the two complete source trees. They are expectations from the trusted host, not facts established by this module. Invalid host inputs throw before dispatch.
- The host pins environment, prepared dependencies and definitions (harness, tests, compiler configuration, manifests and lockfiles) by SHA-256. The host also supplies the expected nonempty test inventory, **not** discovered from either execution. Test IDs are SHA-256 of stable, unique suite/file/case identities. Diagnostic IDs fingerprint normalized compiler diagnostics, including location and a stable occurrence index for duplicates. Use lowercase hexadecimal digests and canonical UTC `Date.toISOString()` timestamps.
- The policy digest covers the versioned clean-pair rule, fixed checks, definitions, dependencies, sorted inventory and pair timeout. Only the trusted image runner may map `backend-tsc-no-emit-v1` to the pinned TypeScript compiler with `--noEmit` and `backend-node-test-v1` to Node with `--import tsx --test --test-concurrency=2` and the trusted `src/**/*.test.ts` inventory (including email tests). No candidate npm scripts, install hooks, shell lines, paths or arbitrary arguments. This profile does not cover `frontend/`.
- Run baseline then candidate under one bounded deadline. A completed reply must echo the exact request, include compiler exit 0 without diagnostics or 1/2 with diagnostics, and test exit 0 without failures or 1 with failures. Counts are derived from validated rows, not a runner summary. Missing, duplicate, changed, skipped, malformed or interrupted results cannot pass. Adapter exceptions become fixed codes; no external messages are stored. An incomplete baseline stops dispatch. A complete but failing baseline can be compared, never promoted. New failures take precedence over existing failures, even when another failure disappears.

## Phase 7D-C: local synthetic projects only

`verifyDockerProject(host, input, signal)` is a trusted-host operation, not an Omega tool, a workflow default or a sixth agent. Its entire project is the reviewed `offline/reviewed-numbers` Git module `src/number.ts` plus the image's compiler configuration, locked dependencies and two regression cases. The fixture exports `count` so the test can assert its runtime value. No general repository export, arbitrary code or production result is supported. The real CodeGuardian backend suite is **not** the inventory of this synthetic project.

The operator must independently pin `dockerSuiteHash(image)` in the Phase 7C policy **before** repair. On every invocation supply the original artifact reference and exact patch resolver, scanner binding, isolated run and object roots, and a fresh `verify` approval. The adapter checks the original binding, reconstructs the candidate, checks the single allowed delta, formatting and trusted tests, and pins the two reviewed source hashes. Required Sonar analysis remains unavailable. No checkpoint can select Docker or supply authority. Never use the test-only approval helper for a real repository.

Omega 1.5.0's container provider requires a writable bind workspace and does not support Windows workspace deletion. This adapter uses Docker Engine API v1.45 over the fixed Desktop Linux named pipe (or local Linux socket), without a CLI, pull endpoint, registry credentials or mounts. Both containers run as `10001:10001`, with no network, no privileges/capabilities, no escalation, read-only root, two 64 MiB tmpfs areas, 1 GiB memory including swap, two CPUs and 128 processes. The only payload is the non-sensitive, allowlisted module encoded in the container argv (visible to the trusted daemon). The image link `src/number.ts` targets only its own disposable input area. The image's tests, reporter and dependencies stay read-only.

Host inspection checks the image, effective controls, unique ownership, process exit, bounded framed output and removal. `runner.mjs` captures each tool separately (12 s, 64 KiB), reads structured test events rather than stdout claims and emits digests only. The 55 s pair budget and earlier grant expiry cancel work. Creation has a 20 s cap. On cancellation, an in-flight create has at most 5 s remaining to recover its ID, never permission to start. Cleanup has its own 5 s deadline. `rehearseDockerProject` is always mock evidence. Only the genuine local path can return `verified` for this fixture, not a workflow or Sonar result.

A receipt distinguishes a failed connection before dispatch, a rejected create, an uncertain completion and an acknowledged create. It keeps `failure` separately from `cleanupFailure` without daemon messages. An uncertain create can be recovered by random name **and** matching ownership label, never by name alone. A 404 by name cannot rule out a late create. A DELETE status alone cannot establish absence: the exact container ID must be confirmed absent. `CLEANUP_UNCONFIRMED` blocks verification. After daemon loss or a host kill, reconcile only the exact owned container; never prune unrelated resources.

**Phase 7D-C1 operator evidence (manual, synthetic only).** On Docker Desktop Engine 29.10.2 (Linux AMD64), the original 5 s create timeout was followed by a name lookup 404. With the 20 s cap, the operator reported a passing genuine integration test: baseline create returned 201 in 10,906 ms (flush 5 ms, headers 10,904 ms), candidate in 270 ms. Both used the same reviewed immutable image and distinct container IDs. Each compiled with exit 0, passed 2/2 regressions and had DELETE 204 followed by ID inspection 404. The operator then repeated the test with temporary tracing removed and the final full-ID and regression assertions: 1/1 passed, with no skipped or cancelled tests. Both phases again reported removal (204), and the labeled and independent full container listings were empty. This is not repository repair, repository-wide verification or candidate-specific SonarQube evidence.

## Image preparation (separate network approval required)

Review the trusted checkout, base platform digest and lockfile first. The full Debian Node image must supply Node 24.18.0 and root-owned `/usr/bin/git`; the container tests exercise SHA-1 and SHA-256 Git object formats. The build downloads that pinned base and locked npm packages including dev and Linux optional dependencies (TypeScript, tsx, esbuild); lifecycle scripts are disabled. No install runs during verification. `--stage` creates a new seven-file temporary context: Dockerfile, runner, reporter, synthetic test, root package and lock manifests and tsconfig, normalized to LF. No `.git`, `.env`, npm config, candidate, checkout tree, host `node_modules`, runs or frontend. Never substitute `.` for the context.

```powershell
$docker = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin\docker.exe'
& $docker buildx imagetools inspect node:24.18.0-bookworm
$base = Read-Host 'Reviewed linux/amd64 sha256: digest'
if ($base -cnotmatch '^sha256:[a-f0-9]{64}$') { throw 'Invalid base digest' }
$build = node --import tsx scripts/prepare-verification.ts --stage | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$build.context) { throw 'Context preparation failed' }
try {
  & $docker --context desktop-linux build --platform linux/amd64 --load --build-arg "BASE_DIGEST=$base" --build-arg "DEPENDENCIES=$($build.dependencyDigest)" --build-arg "DEFINITIONS=$($build.definitionsDigest)" --tag codeguardian-verifier:synthetic-v1 $build.context
  if ($LASTEXITCODE -ne 0) { throw 'Image build failed' }
} finally { Remove-Item -LiteralPath $build.context -Recurse -Force }
& $docker --context desktop-linux image inspect --format '{{.Id}} {{json .Config.Labels}}' codeguardian-verifier:synthetic-v1
node --import tsx scripts/prepare-verification.ts --review
```

For an already built image, from the repository root in Windows PowerShell, run the following and enter the independently reviewed immutable image ID. The script checks the local endpoint, platform, profile and both input digests, scopes `CODEGUARDIAN_VERIFICATION_IMAGE` to `docker.integration.ts`, restores its prior value and reports the labeled inventory. It does not build or pull. The integration test fails rather than skipping when the approved image or required controls are unavailable. Normal `npm test` never discovers it.

```powershell
.\scripts\diagnose-verification.ps1
```

## Deferred integration

Only later, key durable execution claims by the complete binding, reconcile interrupted jobs, and revalidate authenticated evidence before projecting compact `typescript`, `automated-tests` and `regression` checks to Agent 4. Keep one final result per attempt, original patch and retry budget intact. Leave Agent 5, React and email on their existing contracts. No SonarQube claim until separate candidate-bound analysis (Phase 7E).
