# Shared reviewed source identity — v1

This module measures a specified set of source files. It does not read the filesystem, authorize an operation, establish Git provenance, check edit semantics, execute a project or confirm a repair. Both consumers must measure their own bytes. The **same content** has the same manifest across runs, tools and machines. A **binding** also identifies one reviewed repair attempt.

## TypeScript API

Import `SourceFile`, `SourceEntry`, `SourceManifest`, `createSourceManifest` and `validateSourceManifest` from `../shared/manifest.js`. Import `SourceAttempt`, `SourceBinding`, `bindSourcePair` and `validateSourceBinding` from `../shared/binding.js`. All fields are readonly.

- `SourceFile`: `{ path: string; bytes: Uint8Array }` (including Buffer views). `SourceEntry`: `{ path: string; size: number; digest: string }`.
- `SourceManifest`: `{ kind: "source-manifest/v1"; inventoryDigest: string; files: readonly SourceEntry[]; digest: string }`.
- `SourceAttempt`: project binding fields `repository`, `baseCommit`, `workflowRunId`, `taskId`, `retryCount`, `patchRef`, `policyDigest` plus `filePath`. Supply just these fields, not an entire grant or project binding.
- `SourceBinding`: `SourceAttempt` plus `kind: "source-binding/v1"`, `baselineManifestDigest`, `candidateManifestDigest` and `digest`.
- `createSourceManifest(inventory, sources)` measures a reviewed `readonly string[]` and independent `readonly SourceFile[]`. `validateSourceManifest(inventory, sources, claim)` remeasures and compares the entire canonical record to an `unknown` claim.
- `bindSourcePair(input, inventory, baseline, candidate)` takes a `SourceAttempt` and two source arrays with the same reviewed inventory. It remeasures both, requires exactly the named file to differ and checks the canonical Agent 3 patch reference. `validateSourceBinding(input, inventory, baseline, candidate, claim)` also compares the full binding to an `unknown` claim. Use the current independent attempt, **not** the claim's own metadata.

Success returns a fresh frozen manifest (including entries and array) or binding, never a caller's claim. Invalid or unsupported input throws; stop rather than filtering, substituting the checkout or passing partial evidence. The module stores no source or patch text in its outputs.

## Canonical format

`H` is SHA-256, lowercase hex without a prefix. `J` is UTF-8 of compact `JSON.stringify` on the following exact ordered arrays, without a BOM or trailing newline. Numbers are integer byte counts or retry indices. Never hash object insertion order. Sort paths ascending by UTF-16 code units, case sensitive, without locale collation. No Unicode, whitespace, BOM, path or newline rewriting.

```text
paths = sorted reviewed file paths
inventoryDigest = H(J(["source-inventory/v1", paths]))
rows = [[path, byteLength, H(rawBytes)], ...] in paths order
manifest.digest = H(J(["source-manifest/v1", inventoryDigest, rows]))
binding.digest = H(J(["source-binding/v1", repository, baseCommit, workflowRunId,
  taskId, retryCount, filePath, patchRef, policyDigest, baselineManifestDigest, candidateManifestDigest]))
```

The patch reference remains `patch:sha256:` plus `H(J([workflowRunId, taskId, retryCount, baseCommit, originalFileDigest, patch]))`. As in `PatchStore.publish`, `patch` is Omega's nonempty `unifiedDiff(filePath, before, after)` plus one LF. Empty, unavailable or oversized diffs fail. This comparison does not replace loading and validating the authentic private artifact or independently checking the intended edit. Use the full approved 40/64-hex Git commit and exact existing ID spelling. Policy identity is the independently pinned `ProjectBinding.policyDigest`; keep scanner configuration and execution environment evidence separate.

## Inventory and trusted reader

- The host approves a nonempty exact inventory before measuring either phase. Never discover it from candidate output. One v1 manifest covers **only** that inventory, not necessarily an entire repository. No additions, omissions, duplicate paths, changes of case, conflicting directory spellings or file/directory overlaps. Paths use `/`, Phase 7C `checkPath` rules, at most 240 characters and 16 components. Only permitted `.ts` (not `.d.ts`), `.txt` and `.md` paths qualify. Protected names and unsafe path forms stay forbidden.
- At most 4,096 files, 128 KiB per file and 16 MiB total per tree. The Phase 7C `decodeSnapshot` UTF-8, control-character and sensitive-content checks apply. Hash exact bytes, including any UTF-8 BOM and CRLFs. Supply plain records, dense arrays and stable non-shared byte views from the trusted reader. No digests in place of bytes. No untrusted executable JS objects or proxies.
- The host must verify repository-to-object-store mapping, exact Git commit/tree/blob identities and regular `100644` modes, directory containment, no aliases, links, submodules or concurrent writers, and complete enumeration of the approved export. Bound reads **before** allocation. Keep measured inputs immutable through use or remeasure at the consumer boundary. The module cannot prove any of these facts from supplied bytes. A digest is not a signature or a grant.
- Manifests, lockfiles, compiler configuration, dependencies, tooling and protected content are not automatically exportable. Pin separately reviewed non-source inputs independently. If a required source cannot be represented safely, block the operation; do not silently drop it. A broader profile needs explicit review/versioning.

## Published synthetic test vectors

Both manifests use these three paths. The first row is UTF-8 `Café` followed by CRLF (hex `436166c3a90d0a`); the last has no final newline. Escape sequences in the table represent bytes, not literal backslashes.

| Path | Baseline bytes | Candidate bytes | Size | SHA-256 |
| --- | --- | --- | ---: | --- |
| `README.md` | `Café\r\n` | unchanged | 7 | `78a89bda2f30b29028215c6f53e17e1900f6a30abf3bf09f7519749ee914df00` |
| `src/a.ts` | `export const x = 1;\n` | — | 20 | `b40dedde60828bf61d1fadbfc3bb7ea2e0421e9511d22f1b5fb44ae5ba07dbb3` |
| `src/a.ts` | — | `export const x = 2;\n` | 20 | `75758b734961c0d811915ed18890376202faf7249003733ce3af41a66ecc42d1` |
| `src/z.txt` | `end` | unchanged | 3 | `361e48d0308f20e32dba5fb56328baf18d72ef0ccb43b84f5c262d2a6a1fc6c8` |

```text
inventory  f47528007887f11b9643ece1b6b54b1bf78529fe2303477b39007cb4888ec7ad
baseline   51b13b9838c1ef00f2406e3136d385c9c22763ea10aef4ba65f3260b1d506ea6
candidate  90d3d43f493900f9254d2a6b0346b25ef9a50b97654c520c55792ead68faa50c
binding    e21ce627e3db08c7cba5d286c7d76805420bc032dc8b9ede33c80bd0d051adde
```

The binding uses the exact `attempt` in [tests/fixtures.ts](tests/fixtures.ts): `offline/example`, forty `1` digits, `vector-1`, `10000000-0000-8000-8000-000000000001`, retry 0, `src/a.ts`, `patch:sha256:1f03e1d7cd100952fad2f1f04a925f9a5cd7f2d4e857d0d9b73cbf881fa6ccd1`, and `H(UTF-8("vector-policy"))`.

## Consumer handoff

**Shreyan — Phase 7D-D2:** Revalidate the grant and stored patch, independently reconstruct the approved baseline and candidate and validate the edit. Supply the approved path inventory and exact measured input bytes to `bindSourcePair`. Measure both actual isolated inputs with `createSourceManifest` and compare against the corresponding binding digests before execution. Retain the v1 binding and manifests in the trusted evidence store alongside authenticated execution, policy, image, definitions, dependency, inventory and cleanup evidence. Do not reinterpret Phase 7D-C `treeDigest` (synthetic module plus definitions) or overwrite existing `baselineDigest`/`candidateDigest` fields. Version the new receipt separately.

**Monish — Phase 7E-C2B:** Obtain the same independent attempt and inventory and authenticate the project receipt. Remeasure both scanner-input exports with `validateSourceManifest` against the respective D2 manifests. Call `validateSourceBinding` on the actual pair against the D2 binding. Refuse any mismatch, including a previous attempt. Bind the matching v1 identity separately to the analysis destination, scope, configuration and task receipts; successful comparison is not analysis evidence. Never promote a 7E-B mock or accept a JSON flag as provenance. No submission or live authorization is implemented here.
