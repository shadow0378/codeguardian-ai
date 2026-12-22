# Backend verification toolchain — D3D.2B (not approved for build or execution)

This is a recipe for the **dependency layer**, not an executable verifier. The
[backend preparation contract](../../src/agents/quality-verifier/project/backend-image.ts)
accepts three files, not a Dockerfile or a harness. It returns `image: "unavailable"`.
The recipe deliberately exits unsuccessfully by default. No build, runtime or
repair authority follows from this directory, a tag, a label or a preparation digest.

## Candidate toolchain inputs (operator metadata, not authentication)

- Platform: `linux/amd64`. Base: `docker.io/library/node:24.18.0-bookworm@sha256:4e9cb555d708e0829c9d93e5eeae9dfab0617b832ca436a690680e0fca735ef5`.
- Node 24.18.0 satisfies npm 12.2.3's reported `^22.22.2 || ^24.15.0 || >=26.0.0`.
  The release bundle reportedly has npm 11.16.0. Never use it to install npm or
  project dependencies. Fetch `https://registry.npmjs.org/npm/-/npm-12.2.3.tgz`
  without redirects in a disposable stage. Required SRI of the compressed bytes:
  `sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==`.
- The bootstrap stage mounts that archive read-only, with networking off. Node
  computes SHA-512 and compares the full canonical SRI before tar runs. Replace
  the bundled CLI tree without lifecycle scripts or dependency resolution; stop
  on path or version mismatch. Both dependency and final stages inherit this
  same root-owned, non-writable CLI. The archive, version-check caches and npm ci
  workspace are not final-image inputs. Builder storage still needs cleanup.
- `backendToolchainSpec` binds these candidates, the v1 definition digest and
  the two builder controls under `backend-toolchain-build/v1`. Its SHA-256 is
  a specification comparison, not an image ID, execution identity or approval.
  The original three-input v1 receipt alone cannot establish this specification.

## Controlled build plan (blocked)

1. Independently authenticate the repository and **linux/amd64 child manifest**
   above. Confirm the index-to-child mapping, OS/architecture, config, layers,
   inherited triggers, volumes, environment, curl, tar, Node and root-owned system
   Git (SHA-1 and SHA-256). The multi-platform index, any upstream parent image,
   attestation manifests, config digest and eventual local output image ID have
   different roles. None can replace this platform manifest. Authenticate npm's
   publisher, exact archive, integrity and bundled contents independently. Neither
   metadata retrieval nor a matching checksum establishes publisher trust.
2. Authenticate a trusted builder and a separate review of the raw recipe and
   `Dockerfile.dockerignore` bytes, frontend version, base, platform, install argv
   and the three input hashes. Record these as a build specification *outside* the
   v1 receipt. `backendBuildDigest` hashes the frozen JS definition, not these
   files. It is `89978f30925ea782c6cd579b1b53638f8dd226bf6e18d08e930b420ed083414e`
   for `backend-image-preparation/v1` at `c38fe8f`. Do not add an unreviewed
   argument or label to bridge the gap.
3. From an independently approved full commit in the trusted object store, supply
   **only** these mode `100644` raw Git blobs, in order. Compare to both the
   reviewed backend pins and `backendImageDefinition.context` before any transfer.
   The Dockerfile rechecks SHA-256 before installation.

   | Root name | Bytes | SHA-256 |
   | --- | ---: | --- |
   | `package-lock.json` | 19169 | `edc8dafe3951ff95832bf7e62b7740a968a0521a172e7ae5851d76d8a6aabd87` |
   | `package.json` | 1290 | `46f9a8e910700e6a7b30bcb0a3833648052ac28f4d28a9583967122b6c356620` |
   | `tsconfig.json` | 332 | `8f290db82dd0ce01923f8e874d4679f97bb49f621d42755cafa38d060ac6a762` |

   The future trusted host must create a fresh private context outside all source,
   run and object roots, using exclusive writes and no other writers. Reopen and
   remeasure exact names, sizes, regular single-link identities and bytes; reject
   aliases, links, extra entries or mutation. No checkout, filters, text pipelines,
   normalization or `scripts/prepare-verification.ts` (synthetic, seven files).
   Pass the reviewed Dockerfile separately, by external file path with its sibling
   ignore file. These are builder controls, **not** context members. The deny-all
   filter is backup only. Never use the repository root: no `.git`, `.env*`,
   credentials, npm/user config, local dependencies, runs, temp, frontend, source,
   tests, candidates or staged support files. Reconcile and remove only owned
   context entries on every outcome; unconfirmed disposal blocks acceptance.
4. Obtain explicit one-build, local-load and network approvals for the pinned
   base, npm archive and locked public packages. Use an isolated local BuildKit
   builder supporting heredocs and read-only stage mounts, no untrusted caches,
   implicit proxies, secrets, SSH, extra contexts, build arguments or entitlements.
   Confirm the reported `desktop-linux` builder (Buildx 0.39.0, BuildKit 0.35.2),
   frontend and local store. Refuse tag collisions. Never target the synthetic
   verifier. Restrict egress externally to the base fetch, archive acquisition and
   `npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund`
   downloads. Lock v3 pins integrity. Disable esbuild's install hook despite
   `allowScripts`; Linux needs optional `@esbuild/linux-x64` 0.28.2. The other
   install hook, fsevents, is Darwin-only. Do not install at runtime.
5. Independently inspect the resulting content ID, platform, base lineage, layers,
   embedded environment, absence of volumes, installed graph and binary hashes,
   ownership, user, workdir and disabled entrypoint. Verify build checks actually
   ran: TypeScript 5.9.3, tsx 4.23.16 preload, Node types 22.20.8, `node:test`,
   native esbuild version and transform. Record build provenance; do not infer
   identical image bytes from locked inputs. The synthetic `inspectImage` and
   `confinement()` validate a different image, payload and mount policy.

### Proposed PowerShell invocation — review only

Only after all preflight checks and approvals above. The trusted host must hold
exclusive control of a freshly measured private absolute `$stage` directory with
`controls/` (two raw files) and `context/` (three raw files). It must verify the
CLI path, builder, empty destination tag and sanitized environment separately.
This invocation does not stage files, authenticate them or authorize a build.

```powershell
$docker = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin\docker.exe'
if (-not $stage -or -not [IO.Path]::IsPathRooted($stage)) { throw 'Missing private stage' }
$recipe = Join-Path $stage 'controls\Dockerfile' -ErrorAction Stop
$context = Join-Path $stage 'context' -ErrorAction Stop
& $docker --context desktop-linux buildx build --builder desktop-linux `
  --platform linux/amd64 --target toolchain --no-cache --load `
  --file $recipe --tag codeguardian-backend:toolchain-d3d2b $context
if ($LASTEXITCODE -ne 0) { throw 'Backend toolchain build failed' }
```

## Before any genuine verifier can use it

- **Layout gate:** revisions without `docker/backend` remain valid for existing
  offline workflows, never evidence of a build. If present, the directory must
  contain exactly the pinned regular Dockerfile, Dockerfile.dockerignore and
  README.md as one set. The complete `3aec218` set remains recognizable only
  for compatibility; neither it nor an absent directory establishes the new
  specification. Never mix revisions. The reader checks Git IDs without opening non-source
  blobs for baseline observation. Paired reconstruction additionally checks the
  two controls' raw SHA-256 values. Documentation is not a builder control.
  Nothing here is exported or staged. Recheck the pins against actual raw Git
  blobs after commit; edits, including line endings, require new pins and review.
- **Identity gate:** independently pin a future verifier-owned bundle and its
  dependency closure outside the project mount. Version the build/inspection
  contract to bind the recipe, filter, bundle, entrypoint and effective isolation;
  preserve the v1 three-blob comparison. Coordinate any new TS support and tests
  with `backend-inventory.ts` and `tests/backend-image.test.ts`. After final image
  inspection, bind actual image, runner, compiler and reporter hashes, reviewed
  per-file node topology and limits via `backendHarnessDigest`, then rederive the
  v2 suite, policy, preparation and execution expectations **before repair**.
  Never bake a digest that depends on the final image ID into that same image.
- **Execution gate:** `rehearseBackend` uses fixture pins, `superviseFixture`
  launches only `tests/runner-child.ts`, and `collectFramework` expects synthetic
  file envelopes. These are not a CLI, genuine reporter or process-tree guard.
  Do not copy them from staged source or invoke `runner-cases.ts` as the suite.
  A future measured runner must fix executable paths and argv (`tsc --noEmit`;
  `node --import tsx --test --test-concurrency=2` plus the exact reviewed paths),
  with no package scripts, discovery, user loaders or candidate-selected imports
  for trusted code. The empty `/opt/codeguardian/project` mount point keeps
  image-owned `/opt/codeguardian/node_modules` in the ancestor resolution path.
  Verify resolution, including Node types and child processes, on Linux.
- **Evidence gate:** keep the supervisor and reporter authority outside the tested
  process and its writable namespace. Independently witness per-file execution,
  nested starts/ends, hooks, summaries and exits. Protect separate bounded runner,
  supervisor and framework channels bound to a fresh one-use run, phase and
  manifest. Candidate stdout, same-process events and fixture pipe hashes cannot
  authenticate evidence. D3C.1 `would-pass` is still offline only.

## Runtime requirements for the future host (not tested)

The image selects `10001:10001`, root-owned non-writable dependencies and a closed
entrypoint. The host must verify the **effective** configuration before start:

- One fresh container per phase, immutable image ID, fixed environment, read-only
  root and one read-only, lease-bound D3B.2 tree at the mount point, no writable
  aliases. Verify UID readability without relaxing host ACLs. Independently
  remeasure exact files, toolchain, shared and full-tree bindings before and after.
  D3B.3's baseline-only observation grants no build, mount or execution rights.
- Only bounded private `/tmp` tmpfs (`nosuid,nodev,noexec`, mode 0700, matching
  UID/GID; HOME and TMPDIR there). No external networking, isolated loopback only,
  private namespaces, drop all capabilities, no-new-privileges, no privileged mode,
  devices, Docker socket, host secrets, broad binds or inherited Node options.
  Enforce CPU, memory/swap, PID, scratch, log and monotonic time limits.
- Record an independent nonce and exact resource IDs. On exit, overflow, timeout,
  lost lease or cancellation, stop the entire owned process tree, drain channels,
  confirm exits/signals, OOM state and no descendants independently. Reconcile
  late creates by name **and** nonce, confirm removal by exact ID and release
  mounts before staging disposal. Bound cleanup separately. Uncertainty vetoes
  evidence and blocks reuse pending reconciliation; never sweep by prefix.

## Calibration is a separate approval, not production policy

Recheck the operator's `desktop-linux` capacity and concurrent load. Under a
separately authorized bounded measurement plan, repeat cold and warm baseline
compilation alone, regression alone, then combined in order. Record wall and CPU
time, throttling, peak memory/OOM, PID/thread high water, link-capable scratch,
loopback, nested reporting, stream sizes and cleanup latency. Exercise cancellation,
overflow and orphan recovery with controlled fixtures. Compare evidence **before
buffering** against 32 KiB runner, 4 KiB supervisor and 4 MiB framework per phase,
256 diagnostics, 10,000 nodes and depth 32. Keep console noise separate and bounded.

Investigate the reported 600-second combined-run timeout by separating compiler
work, contention, I/O, worker waits and cleanup. It is not a deadline recommendation.
The synthetic 55 s policy, 60 s preparation/grant limits and current 60 s clean-pair
ceiling are not evidence that two compile/regression phases fit. Review measured
headroom, pair deadline, lease lifecycle and cleanup budget together; reauthorize
and rebind policy before execution. Do not extend an existing grant.
