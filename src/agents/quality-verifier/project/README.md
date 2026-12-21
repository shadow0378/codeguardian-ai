# Project comparison: offline policy and opt-in synthetic Docker verification

`runMockComparison(target, policy, execute, signal?)` exercises the backend project policy with an injected, trusted fake. It is not an Omega tool, a grant, a structural check, a SonarQube analysis or a production `VerificationResult`. Even an entirely clean comparison is `mock-project-comparison/v1`, `verified: false`, `outcome: "would-pass"`. Never import these records into workflow checkpoints or infer real execution from a JSON field. There is no production promotion API. The separate Docker entry point below does not accept comparison records or an injected executor.

## Inputs and comparison

- Supply the exact repository, full Git revision, logical run, task and retry index, persisted patch reference and SHA-256 digests of the two complete source trees. They are expectations from the trusted host, not facts established by this module. Invalid host inputs throw before dispatch.
- The host pins environment, prepared dependencies and definitions (harness, tests, compiler configuration, manifests and lockfiles) by SHA-256. The host also supplies the expected nonempty test inventory, **not** discovered from either execution. Test IDs are SHA-256 of stable, unique suite/file/case identities. Diagnostic IDs fingerprint normalized compiler diagnostics, including location and a stable occurrence index for duplicates. Use lowercase hexadecimal digests and canonical UTC `Date.toISOString()` timestamps.
- The policy digest covers the versioned clean-pair rule, fixed checks, definitions, dependencies, sorted inventory and pair timeout. Only the trusted image runner may map `backend-tsc-no-emit-v1` to the pinned TypeScript compiler with `--noEmit` and `backend-node-test-v1` to Node with `--import tsx --test --test-concurrency=2` and the trusted `src/**/*.test.ts` inventory (including email tests). No candidate npm scripts, install hooks, shell lines, paths or arbitrary arguments. This profile does not cover `frontend/`.
- Run baseline then candidate under one bounded deadline. A completed reply must echo the exact request, include compiler exit 0 without diagnostics or 1/2 with diagnostics, and test exit 0 without failures or 1 with failures. Counts are derived from validated rows, not a runner summary. Missing, duplicate, changed, skipped, malformed or interrupted results cannot pass. Adapter exceptions become fixed codes; no external messages are stored. An incomplete baseline stops dispatch. A complete but failing baseline can be compared, never promoted. New failures take precedence over existing failures, even when another failure disappears.

## Phase 7D-D2: offline CodeGuardian backend inputs

`prepareBackend(review)` and `reconstructBackend(host, input, signal?)` are private-host operations, **not** workflow entry points. The result is `offline-backend-pair/v1`, `verified: false`. No test, compiler command, project module, container or scanner is run. A matching pair is not execution evidence, an approval, or a `VerificationResult`.

### Reviewed profile and inputs

`codeguardian-backend/v2` is for `shadow0378/codeguardian-ai` only. The [inventory](backend-inventory.ts) replaces the a631284 layout. It covers the exact PR #30 merge `504563d47a25449b6ac62be4c8d52d075e3a9c33` (159 compiler inputs, 45 regression files) and the combined D3B.1/C4B layout (164 and 47, adding `backend-image.ts`, `sonar/controlled.ts`, `sonar/transport.ts` and the backend-image and controlled tests). Only that full merge ID selects the smaller set. No fallback to v1 pins, discovery, branch names or test counts. Review each layout change explicitly. Supply an independently reviewed full lowercase Git ID and a dedicated immutable object store mapped to this repository.

| Role | Exact scope at this baseline |
| --- | --- |
| Shared source | `backendSources`: 67 reviewed TS files. The only permitted delta is qualifying one authorized global `parseInt` in `src/agents/task-planner/policy.ts`. |
| Read-only definitions | All reviewed regression entries, fixtures, workers, backend preparation, Sonar acquisition/lifecycle/scanner modules, protected workflow code, `client.ts` under `integrations/sonarqube`, `server/routes.ts`, root TS and scripts, `tsconfig.json`, `omega.agent.json` and the four `docker/verification/` assets needed by offline tests. |
| Dependencies | Root `package.json` and lockfile v3 only. No frontend, host `node_modules`, npm configuration, install, lifecycle or package scripts. |
| Never exported | Git metadata, environment/credential files, checkout state, run data, docs, frontend and everything outside the allowlists. Only exact known unrelated entries may be skipped without opening their objects; unknown siblings fail closed. |

The complete plan accounts for these compiler inputs: `quickstart.ts`, `tools.ts`, `skills.ts`, `scripts/**/*.ts` and `src/**/*.ts`. It pins `tsc --noEmit` with strict NodeNext/ES2022, Node types and `skipLibCheck`. The regression plan is `node --import tsx --test --test-concurrency=2` followed by the explicit reviewed files, **not** candidate discovery. The image-only `number.test.ts` is a support asset; `docker.integration.ts` is compiled but never a regression entry point. `quickstart.ts` imports `omega.agent.json`; the scaffold checker is compiled, not run.

The verification-read set is deliberately larger than the shared source set. Some required inputs have protected paths or contain patterns rejected by `decodeSnapshot` (including negative test fixtures). D2 only compares the size and SHA-256 of trusted, separately pinned blobs. It never admits their contents to the shared manifest, candidate edit or source export. They must be independently reviewed and supplied read-only for a future build. Block if safe provisioning or the intended analysis scope cannot be established; do not bypass the shared reader or silently omit a required file.

### Review and reconstruction

1. Before repair, independently supply `BackendReview`: repository, `baseCommit`, a shared v1 baseline manifest, sorted `{path, size, digest}` pins for **every** definition and dependency, a sorted row for every regression file with nonempty, globally unique reviewed case IDs, a trusted harness digest and the existing clean-pair policy timeout. Order paths by UTF-16 code units. Case IDs identify stable file/suite/case occurrences, including nested tests; do not infer them from an execution summary. Example fixtures are **not** genuine pins.
2. Pin the resulting `suiteHash` in the independent Phase 7C `RevisionPolicy` before the original attempt. Supply `BackendHost` outside the tool payload: isolated run/object roots, trusted revision host, exact review, branch, original scanner binding, authenticated `ArtifactRef` and private resolver for the exact persisted diff. A fresh, short-lived `verify` approval must match the original task, diagnostic, attempt, candidate, policy and baseline. The host prevents concurrent writers. Neither possession of a commit nor the plan grants authority.
3. The reader validates the commit, canonical directories and all required `100644` blobs through the existing SHA-1/SHA-256 loose-object checks. No refs, filters, symlinks, hard links, submodules or checkout fallback. Bounds: 256 KiB per compressed/inflated Git object, 512 tree entries, 16 path components, 256 inputs, 128 KiB/file and 4 MiB total per phase, 512 KiB patch. Preparation lasts at most 60 seconds and never outlives the grant.
4. Agent 4's existing `applyPatch`, `verifyEdit` and formatting checks must independently establish the exact one-line change. `validateSourceManifest` remeasures the baseline; `createSourceManifest` measures the candidate. `bindSourcePair` verifies the single changed path and canonical patch identity. No normalization of BOMs, CRLFs or other bytes. `sources(phase)` returns disposable copies of shared files only while the grant remains current. Never persist raw inputs in a checkpoint or report.

**S7773 limit:** the isolated checker can prove an indexed value from a local string declaration. It deliberately cannot infer a string from an unresolved imported function. Representative fixtures for both repair and verification reject the import-derived form, shadowing and ambiguous calls. The real planner's imported-hash pattern therefore remains a blocker, not an approved candidate. Do not change the source or relax the transformation to get a passing example.

### Phase 7E-C2B handoff and D3 prerequisites

Use the [shared contract](../shared/README.md) unchanged. Manifest digests identify content; `binding` additionally pins repository, base commit, run, task, retry, target, patch and the existing `ProjectBinding.policyDigest`. The separate `revisionBinding` and `suiteHash` are comparison values, not credentials. There is no environment identity yet. Do not repurpose synthetic `treeDigest` or project `baselineDigest`/`candidateDigest`. Monish's consumer must authenticate future execution evidence, independently remeasure both scanner exports with `validateSourceManifest`, and use `validateSourceBinding` with the independently approved attempt. Bind destination, scope, configuration and analysis receipts separately. Required Sonar confirmation remains outstanding.

### Phase 7D-D3B.1: offline image preparation only

`prepareBackendImage(review, inputs)` in [backend-image.ts](backend-image.ts) compares a private host's independent `BackendImageReview` with the re-derived v2 suite, policy and frozen build definition. Supply the exact compiler and regression path observations for that revision, not a proposed allowlist. The trusted reader supplies only `package-lock.json`, `package.json`, `tsconfig.json` in that order as regular-file bytes. No checkout read, source export, credentials, npm configuration, Dockerfile, image ID, image lookup, build or execution capability is accepted. An upstream host must authenticate the review and provenance; neither a digest nor this data-only comparison can do so.

The context pins are SHA-256 over raw `504563d` Git blobs, not a CRLF checkout. Every byte must also match the reviewed profile. This pins root scripts, the complete lockfile v3 graph and integrity fields, and the strict NodeNext project. Changes require reviewing the exact blobs, tool versions and policy together. The future build requires locked `npm ci` with development and optional packages, no lifecycle scripts (including esbuild despite `allowScripts`), no audit/fund, and no runtime installation. Review Linux x64 esbuild operation without postinstall; Darwin-only fsevents is not a Linux dependency. The dependency digest describes inputs, not an installed filesystem or reproducible image.

**Unavailable for execution.** No trusted base digest is supplied. Independently confirm the `linux/amd64` platform manifest for `node:24.18.0-bookworm` before supplying its full `sha256:` digest. Confirm Node, npm (12.2.3 is the local target, not evidence of the bundled version), TypeScript, tsx, native tools and root-owned system Git supporting both object formats. A different toolchain requires new review. The tooling digest binds requirements and the reviewed harness pin, not measured binaries. Independently review a future complete recipe, installed tree, entrypoint, resulting image ID and effective confinement. No tag, label, fixture or preparation digest grants execution or repair.

Later gates: read-only staging and remeasurement, nested-case reporting, link-capable disposable scratch, workers, child processes, loopback without external networking, output bounds and ownership-confirmed disposal. Calibrate CPU, RAM, PIDs, storage and deadlines separately. The synthetic 55-second budget and current 60-second policy/grant ceilings are **not** a backend execution budget. Long-running execution needs separate authorization and rebinding.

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
