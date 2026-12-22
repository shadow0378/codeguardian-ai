import { randomBytes } from "node:crypto";
import { sha256 } from "../../code-repair/workspace.js";
import type { VerificationInput } from "../workspace.js";
import type { BackendHost } from "./backend.js";
import { prepareBackendEvidence, type CompilationEvidence, type OfflineFrames, type RunnerEvidence,
  type SupervisorEvidence } from "./backend-evidence.js";
import { backendHarnessDigest, evidenceLimits, type BackendExecution, type ReviewedNode } from "./backend-execution.js";
import type { BackendImageReview } from "./backend-image.js";
import { backendTests } from "./backend-inventory.js";
import { collectFramework, fixtureNodeId } from "./backend-reporter.js";
import { withBackendStaging } from "./backend-staging.js";
import { superviseFixture, type FixtureScenario } from "./backend-supervisor.js";
import type { Problem } from "./evidence.js";
import { uniqueDigests } from "./policy.js";

// Independent expectations for the fixed synthetic harness. Never derive these pins from events.
function fixtureProfile() {
  const nodes: ReviewedNode[] = [];
  const cases = backendTests.map((path, index) => {
    const ids: string[] = [];
    function add(name: string, kind: ReviewedNode["kind"], parent: string | null, ordinal = 0) {
      const id = fixtureNodeId(path, parent, name, ordinal);
      ids.push(id);
      nodes.push(Object.freeze({ id, kind, parent }));
      return id;
    }
    if (index) add("sample", "test", null);
    else {
      const group = add("group", "suite", null);
      const nested = add("nested", "suite", group);
      const parent = add("parent", "test", nested);
      add("leaf", "test", parent);
      add("leaf", "test", parent, 1);
    }
    return Object.freeze({ path, ids: Object.freeze(ids) });
  });
  const review = Object.freeze({ imageDigest: sha256("fixture-only:no-image"), runnerDigest: sha256("fixture-only:runner/v1"),
    compilerDigest: sha256("fixture-only:typescript/v1"), reporterDigest: sha256("fixture-only:node/v1"), nodes: Object.freeze(nodes) });
  return { review, harness: Object.freeze({ cases: Object.freeze(cases), harnessDigest: backendHarnessDigest(review) }) };
}
const { review, harness } = fixtureProfile();
export const syntheticBackendHarness = harness;
export const syntheticBackendReview = review;

type Identity = RunnerEvidence["identity"];
type Stage = Awaited<ReturnType<typeof withBackendStaging>>;

export function compilationResult(identity: Identity, { data, exitCode }: { data: unknown[]; exitCode: number }): CompilationEvidence | Problem {
  if (!Array.isArray(data) || data.length > evidenceLimits.diagnostics || !uniqueDigests(data) ||
      !(data.length ? [1, 2] : [0]).includes(exitCode)) return "INVALID_RESULTS";
  return { started: true, completed: true, exitCode, compilerInputs: identity.compilerInputs, diagnostics: [...data] };
}

async function phase(identity: Identity, manifest: BackendExecution["manifest"], scenario: FixtureScenario,
                     origin: number, signal: AbortSignal) {
  const compile = scenario === "compiler-error" || scenario === "hang";
  const compiler = await superviseFixture("compilation", compile ? scenario : "pass", identity, origin, manifest.timeoutMs, signal);
  if ("problem" in compiler) return compiler.problem;
  const compilation = compilationResult(identity, compiler.report);
  if (typeof compilation === "string") return compilation;
  const tests = await superviseFixture("regression", compile ? "pass" : scenario, identity, origin, manifest.timeoutMs, signal);
  if ("problem" in tests) return tests.problem;
  const framework = collectFramework(identity, manifest.files, tests.report);
  if (typeof framework === "string") return framework;
  const supervisor: SupervisorEvidence = { kind: "offline-supervisor/v1", identity,
    compilation: compiler.observation, regression: tests.observation };
  const regression = { started: true, completed: true, exitCode: tests.report.exitCode, manifestDigest: identity.manifestDigest };
  return (stage: Stage): OfflineFrames => {
    // D3B.2 returns only after equal pre/post measurements AND confirmed cleanup. No staged path goes to a worker.
    const measured = stage[identity.phase];
    const before = { sourceDigest: measured.manifestDigest, treeDigest: measured.digest };
    const runner: RunnerEvidence = { kind: "offline-runner/v1", identity, before, after: { ...before },
      compilation, regression, complete: true, truncated: false };
    return { runner: JSON.stringify(runner), supervisor: JSON.stringify(supervisor), framework: JSON.stringify(framework) };
  };
}

const incomplete = (reason: Problem) => ({ kind: "offline-backend-fixture/v1", outcome: "incomplete", reason,
  verified: false, executionAuthorized: false, repairAuthorized: false } as const);

/** Offline rehearsal only. Fresh authorized reconstruction and staging, but only the two fixed fixture operations execute. */
export async function rehearseBackend(host: BackendHost, input: VerificationInput, image: BackendImageReview,
                                      candidate: FixtureScenario = "pass", signal = new AbortController().signal) {
  if (signal.aborted) return incomplete("CANCELLED");
  let active: Promise<unknown> | undefined;
  try {
    const { manifest, openRun } = await prepareBackendEvidence(host, input, image, review, signal);
    const run = openRun(randomBytes(32).toString("hex"));
    async function collect(lease: AbortSignal) {
      const origin = performance.now();
      const baseline = await phase(run.baseline, manifest, "pass", origin, lease);
      if (typeof baseline === "string") return baseline;
      const after = await phase(run.candidate, manifest, candidate, origin, lease);
      if (typeof after === "string") return after;
      return { baseline, after };
    }
    let pair: Awaited<ReturnType<typeof collect>> | undefined;
    const stage = await withBackendStaging(host, input, image, async (_, lease) => {
      const pending = collect(lease);
      active = pending;
      pair = await pending;
    }, signal);
    if (signal.aborted) return incomplete("CANCELLED");
    if (!pair || typeof pair === "string") return incomplete(pair ?? "INCOMPLETE");
    if (stage.binding.digest !== run.baseline.bindingDigest || stage.revisionBinding !== run.baseline.revisionBinding ||
        stage.preparationDigest !== run.baseline.preparationDigest) return incomplete("IDENTITY_MISMATCH");
    return run.compare(pair.baseline(stage), pair.after(stage));
  } catch {
    return incomplete(signal.aborted ? "CANCELLED" : "INFRASTRUCTURE_FAILURE");
  } finally {
    // A revoked staging lease can finish before its callback. Always drain the independent supervisor.
    await active?.catch(() => {});
  }
}
