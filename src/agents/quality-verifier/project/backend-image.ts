import { isDeepStrictEqual, types } from "node:util";
import { sha256 } from "../../code-repair/workspace.js";
import type { SourceFile } from "../shared/manifest.js";
import { validateBackendInventory } from "./backend-inventory.js";
import { backendLimits, prepareBackend, type BackendPlan, type BackendReview } from "./backend-profile.js";
import { isDigest } from "./policy.js";

// SHA-256 of the exact 504563d Git blobs, not the platform checkout. Pin the
// entire v3 graph (including integrity, optional packages and install hooks),
// not just direct dependency ranges. A dependency update requires code review.
const context = Object.freeze({
  "package-lock.json": "edc8dafe3951ff95832bf7e62b7740a968a0521a172e7ae5851d76d8a6aabd87",
  "package.json": "46f9a8e910700e6a7b30bcb0a3833648052ac28f4d28a9583967122b6c356620",
  "tsconfig.json": "8f290db82dd0ce01923f8e874d4679f97bb49f621d42755cafa38d060ac6a762"
});

// Requirements, not observations about any image. v1 records the compatibility
// target; the separate pinned bootstrap below specifies how v2 obtains npm.
const tools = Object.freeze({ node: "24.18.0", npm: "12.2.3", typescript: "5.9.3", tsx: "4.23.16",
  nodeTypes: "22.20.8", esbuild: "0.28.2", native: "@esbuild/linux-x64@0.28.2",
  git: "/usr/bin/git", gitFormats: Object.freeze(["sha1", "sha256"]) });

// Non-executable build specification. No caller-supplied recipe, npm config,
// script, dependency directory, source tree, or environment overrides.
export const backendImageDefinition = Object.freeze({
  policy: "backend-image-preparation/v1", platform: "linux/amd64", base: "node:24.18.0-bookworm",
  context, tools, install: Object.freeze(["npm", "ci", "--include=dev", "--include=optional",
    "--ignore-scripts", "--no-audit", "--no-fund"]),
  runtimeInstall: false, independentImageReviewRequired: true
} as const);
export const backendBuildDigest = sha256(JSON.stringify(backendImageDefinition));

// Separate from v1's three context inputs. Git IDs include the blob header;
// digest is SHA-256 of the raw payload only. These pins are not build approval.
export const backendBuildControls = Object.freeze([
  Object.freeze({ name: "Dockerfile",
    sha1: "782dbbcb59a711d2730b46e0a65d4002c81ebbb3",
    sha256: "9b338a0fcbc3d03131360739dca4891be91a392ad96d736d0172d5f0a44b0fcc",
    digest: "e0d4c732c76142f6b9e0c6ebba4a8acff83a0b7a3314a0680163f72227c7fe97" }),
  Object.freeze({ name: "Dockerfile.dockerignore",
    sha1: "910ae30246ab18e3140a3d553e6ba9c0fb6d608c",
    sha256: "6263fd4bbd40011e95c58cb5fc227f22cdeb40cca7ac77893da125c8447d3ded",
    digest: "3e2736a108db20b5da7a6f46fbc5d617ea1b1d976b02b123c9a6a542c3e63a46" })
]);

// Candidate metadata only. Bind the existing context, tools and install argv by
// digest without reinterpreting v1 or treating either control as a source file.
export const backendToolchainSpec = Object.freeze({
  kind: "backend-toolchain-build/v1", preparationPolicy: "backend-image-preparation/v2",
  definitionDigest: backendBuildDigest, platform: backendImageDefinition.platform, target: "toolchain",
  base: Object.freeze({ kind: "platform-manifest", reference: `docker.io/library/${backendImageDefinition.base}`,
    digest: "sha256:4e9cb555d708e0829c9d93e5eeae9dfab0617b832ca436a690680e0fca735ef5" }),
  npm: Object.freeze({ version: tools.npm, tarball: "https://registry.npmjs.org/npm/-/npm-12.2.3.tgz",
    integrity: "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==" }),
  controls: backendBuildControls
} as const);
export const backendToolchainDigest = sha256(JSON.stringify(backendToolchainSpec));

/** Independently supplied by the private host, not the candidate or an image label. */
export interface BackendImageReview {
  readonly backend: BackendReview;
  readonly profile: string;
  readonly suiteHash: string;
  readonly policyDigest: string;
  readonly preparationPolicy: string;
  readonly platform: string;
  readonly baseImageDigest: string;
  readonly buildDefinitionDigest: string;
  /** Required exactly for v2. Compared as data, never executed or used as a URL. */
  readonly toolchain?: typeof backendToolchainSpec;
}

export interface BackendImageInputs {
  readonly compiler: readonly string[];
  readonly tests: readonly string[];
  /** Exact regular-file bytes from the trusted reader in canonical path order. */
  readonly files: readonly SourceFile[];
}

function invalid(): never {
  throw new TypeError("Invalid reviewed backend image preparation.");
}

function checkContext(plan: BackendPlan, files: readonly SourceFile[]) {
  const entries = Object.entries(context);
  if (!Array.isArray(files) || files.length !== entries.length || Reflect.ownKeys(files).length !== entries.length + 1) invalid();
  for (const [index, [path, digest]] of entries.entries()) {
    const file = files[index];
    const bytes = file?.bytes;
    const pin = plan.inputs.find(input => input.path === path);
    if (!types.isUint8Array(bytes) || types.isSharedArrayBuffer(bytes.buffer) || bytes.byteLength > backendLimits.fileBytes ||
        !isDeepStrictEqual(file, { path, bytes }) || !pin || pin.size !== bytes.byteLength ||
        pin.digest !== digest || sha256(new Uint8Array(bytes)) !== digest) invalid();
  }
}

/** Offline identity comparison only. Does not read the checkout, install, stage, inspect or authorize an image. */
export function prepareBackendImage(review: BackendImageReview, inputs: BackendImageInputs) {
  const { backend, baseImageDigest } = review;
  const plan = prepareBackend(backend);
  const { kind: profile, repository, baseCommit, suiteHash, policyDigest, dependencyDigest, definitionsDigest } = plan;
  const { platform } = backendImageDefinition;
  const pinned = review.preparationPolicy === backendToolchainSpec.preparationPolicy;
  const preparationPolicy = pinned ? backendToolchainSpec.preparationPolicy : backendImageDefinition.policy;
  const buildDefinitionDigest = pinned ? backendToolchainDigest : backendBuildDigest;
  const { compiler, tests, files } = inputs;
  if (typeof baseImageDigest !== "string" || !baseImageDigest.startsWith("sha256:") ||
      !isDigest(baseImageDigest.slice(7)) || /^sha256:([a-f0-9])\1+$/.test(baseImageDigest) ||
      (pinned && baseImageDigest !== backendToolchainSpec.base.digest) ||
      !isDeepStrictEqual(review, { backend, profile, suiteHash, policyDigest, preparationPolicy, platform,
        baseImageDigest, buildDefinitionDigest, ...(pinned ? { toolchain: backendToolchainSpec } : {}) }) ||
      !isDeepStrictEqual(inputs, { compiler, tests, files })) invalid();
  validateBackendInventory(baseCommit, compiler, tests);
  checkContext(plan, files);

  const toolingDigest = sha256(JSON.stringify(pinned ? ["backend-tools/v2", tools, backendToolchainSpec.npm, backend.harnessDigest]
    : ["backend-tools/v1", tools, backend.harnessDigest]));
  const kind = pinned ? "offline-backend-image-preparation/v2" : "offline-backend-image-preparation/v1";
  const identity = { profile, repository, baseCommit, suiteHash, policyDigest, preparationPolicy, platform,
    baseImageDigest, buildDefinitionDigest, toolingDigest, dependencyDigest, definitionsDigest,
    manifestDigest: context["package.json"], lockfileDigest: context["package-lock.json"], compilerDigest: context["tsconfig.json"] };
  return Object.freeze({ kind, ...identity, preparationDigest: sha256(JSON.stringify([kind, identity])),
    image: "unavailable", independentImageReviewRequired: true, verified: false,
    executionAuthorized: false, repairAuthorized: false } as const);
}
