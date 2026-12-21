# Candidate SonarQube policy — Phase 7E-B (offline only)

`evaluateMockSonar(plan, pair)` compares two **synthetic** analyses of a single authorized S7773 objective. It does not authorize a repair, run a scanner, read a credential, execute a project or contact a service. There is no workflow, checkpoint or reporting integration. The fixture statuses are local policy vocabulary, not a claim about SonarQube Cloud response fields.

For the sequential acquisition simulation, see [Phase 7E-C2B](ACQUISITION.md). For the stricter, dedicated Free-plan main-context preparation, see [Phase 7E-C4A](SCANNER.md).

## What must match

- `MockPlan` supplies independent fixture expectations, not values inferred from the submitted pair. It pins the original organization, project, branch or PR, analysis ID/time, issue key, rule, component path, line and syntax/context fingerprint. The only supported objective is the existing `Number.parseInt` qualification. The original full revision is `target.baseCommit`.
- `ProjectTarget` binds repository, run, task, attempt, original `patchRef` and both complete tree digests. The plan also pins the two file hashes. A committed candidate has its own distinct full revision; an uncommitted candidate has `null` plus the expected tree and file hashes. Neither a working-tree path nor a branch name identifies the bytes.
- `prepareMockBinding` reuses the Phase 7D-B policy for the expected checks, environment, definitions, dependencies, inventory and budget. `MockProjectReceipt` must match this binding, a separately pinned clean project evidence digest and `would-pass`. It models a reference, not a way to verify a real execution. An isolated pass flag or a raw mock comparison is insufficient.
- Both `MockAnalysis` records bind the same plan, analysis destination, scanner, scope and configuration digests, but distinct phases, task IDs and completed analysis IDs. Each needs successful scanner and task results, complete relevant inventory, positive file inclusion and rule activation. `windowStart` and `asOf` are caller-supplied canonical UTC timestamps, at most one hour apart for this fixture policy. The original observation precedes or equals the window start; baseline then candidate must fit in the window without overlap. The clock can advance without changing the binding.
- The baseline must reproduce an **open** occurrence. Its verification-project issue key can differ from the original project's key. Within the pair the key, rule, file, line and occurrence fingerprint must match. This edit does not move lines; ambiguous relocation is unsupported. `fixed` models an explicit analysis-attributed resolution of that occurrence. Absence, exclusion, acceptance, suppression or an ordinary PR Quality Gate cannot substitute for this evidence.
- `otherFindings` excludes the target. Use one stable SHA-256 fingerprint per relevant occurrence, including a disambiguator for repeated diagnostics. The policy compares sets, not just totals. Both inventories must match their counts, with at most 10,000 unique lowercase hex digests. Canonical serialization sorts digest sets and object keys in locale-independent code-unit order without mutating inputs. Digests detect mismatches; they are not signatures.

## Outcomes and trust boundary

`would-pass` requires a clean mock project reference, positive resolution, no new relevant findings and a passing candidate gate. `rejected` identifies an open target, new findings or a failed gate. `unavailable` indicates missing, malformed, stale, inconsistent or inconclusive evidence. A failed baseline gate is allowed: the baseline must demonstrate the original problem. Target, candidate gate and project assessment remain separate.

Every result is `mock-sonar-assessment/v1` with `verified: false`, `externalConfirmation: false` and repository change `not-assessed`. Neither the fixture nor a serialized verdict is a production `VerificationResult`. Never promote it on recovery. A caller able to fabricate all inputs can simulate a clean pair, **never** genuine provenance. No mock record is an authority, approval or production evidence source.

## Deferred work

Phase 7D-C must independently measure both immutable trees and file hashes, the exact patch, trusted image/environment, test definitions and dependencies. A future host must authenticate the clean compilation and complete regression receipts, check the same binding and retain a private evidence reference. Do not pass Docker handles, credentials or arbitrary commands into this policy.

Live analysis requires a separate authorized host and evidence path, independent reconstruction, controlled source disclosure, pinned scanner configuration, isolated credentials, explicit submission and polling permissions, and durable reconciliation of interrupted submissions. Confirm Cloud plan support, isolated analysis contexts, task-to-analysis and source attribution, effective scope and active rules, complete results and positive resolution semantics externally first. If those cannot be proven, leave verification incomplete. No normal branch or PR gate proves which candidate bytes were scanned or why one finding disappeared.
