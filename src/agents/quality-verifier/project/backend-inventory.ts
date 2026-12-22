import { isDeepStrictEqual } from "node:util";
import { compareDigests as comparePaths } from "./policy.js";

// Explicit v2 inputs. A new path needs review, even if the compiler would discover it.
// Keep the shared v1 source inventory unchanged; verifier infrastructure is pin-only.
function modules(directory: string, ...names: string[]) {
  return names.map(name => `${directory}/${name}.ts`);
}

export const repairTarget = "src/agents/task-planner/policy.ts";

// Only these bytes may enter shared source-manifest/v1. Read access is not edit scope.
export const backendSources = Object.freeze([
  "src/types.ts",
  ...modules("src/agents", "parse-int-policy", "parse-int-source"),
  ...modules("src/agents/code-repair", "agent", "demo", "index", "omega", "parse-int", "patch", "strategies", "workspace"),
  ...modules("src/agents/morning-report", "agent", "checkpoint", "dashboard", "demo", "email", "evidence", "index", "omega"),
  ...modules("src/agents/quality-verifier", "agent", "candidate", "checks", "demo", "index", "omega", "workspace"),
  ...modules("src/agents/quality-verifier/project", "docker-engine", "docker-profile", "docker", "evidence", "executor", "policy"),
  ...modules("src/agents/quality-verifier/shared", "binding", "manifest"),
  ...modules("src/agents/quality-verifier/sonar", "binding", "evidence", "policy"),
  ...modules("src/agents/repository-scanner", "cli", "index"),
  ...modules("src/agents/task-planner", "agent", "demo", "index", "omega", "policy"),
  ...modules("src/integrations/email", "cli", "config", "delivery", "digest", "index", "persisted", "records", "transport"),
  "src/integrations/sonarqube/findings.ts",
  ...modules("src/server", "config", "contracts", "errors", "main", "server", "validation"),
  "src/server/handlers/reporting.ts",
  ...modules("src/server/readers", "email", "files", "runs"),
  ...modules("src/server/services", "activity", "report", "runs", "tasks")
].sort(comparePaths));

const regressionFiles = [
  ...modules("src/agents/code-repair/tests", "agent.test", "omega.test", "parse-int.test", "workspace.test"),
  ...modules("src/agents/morning-report/tests", "agent.test", "channels.test", "integration.test"),
  ...modules("src/agents/quality-verifier/project/tests", "backend-eligibility.test", "backend.test", "comparison.test",
    "docker.test", "executor.test"),
  ...modules("src/agents/quality-verifier/shared/tests", "binding.test", "manifest.test"),
  ...modules("src/agents/quality-verifier/sonar/tests", "acquisition.test", "binding.test", "lifecycle.test", "policy.test", "scanner.test"),
  ...modules("src/agents/quality-verifier/tests", "agent.test", "candidate.test", "integration.test", "parse-int.test"),
  ...modules("src/agents/repository-scanner", "cli.test", "scanner.test"),
  ...modules("src/agents/task-planner/tests", "agent.test", "handoff.test", "omega.test"),
  ...modules("src/integrations/email/tests", "cli.test", "config.test", "delivery.test", "digest.test", "persisted.test", "records.test"),
  "src/integrations/four-agents.test.ts", "src/integrations/sonarqube/client.test.ts",
  ...modules("src/server/tests", "http.test", "reporting.test", "storage.test"),
  ...modules("src/workflow/tests", "authorization.test", "email.test", "recovery.test", "revision-recovery.test", "revision.test", "workflow.test")
];

export const dependencies = Object.freeze(["package-lock.json", "package.json"]);

// Required, but never shared source, repair input or test discovery. The trusted host
// pins each exact blob separately; D2 checks identity only and does not export it.
const support = [
  "tsconfig.json", "omega.agent.json", "quickstart.ts", "skills.ts", "tools.ts",
  ...modules("scripts", "check-scaffold", "prepare-verification"),
  "docker/verification/Dockerfile", "docker/verification/number.test.ts",
  "docker/verification/reporter.mjs", "docker/verification/runner.mjs",
  "src/agents/code-repair/tests/fixtures.ts", "src/agents/morning-report/tests/fixtures.ts",
  ...modules("src/agents/quality-verifier/project", "backend", "backend-inventory", "backend-profile"),
  ...modules("src/agents/quality-verifier/project/tests", "backend-fixture", "docker-fixture", "docker.integration", "fake-engine", "fixtures"),
  "src/agents/quality-verifier/shared/tests/fixtures.ts",
  ...modules("src/agents/quality-verifier/sonar", "acquisition", "lifecycle", "main-context", "scanner"),
  ...modules("src/agents/quality-verifier/sonar/tests", "fixtures", "simulation"),
  "src/agents/quality-verifier/tests/fixtures.ts", "src/agents/task-planner/tests/fixtures.ts",
  ...modules("src/integrations/email/tests", "claim-worker", "fixtures"),
  "src/integrations/sonarqube/fixtures/analysis.ts", "src/server/tests/fixtures.ts",
  // Protected workflow paths and modules matching the shared sensitive-text guard
  // are mandatory trusted inputs, not exceptions to checkPath or decodeSnapshot.
  "src/integrations/sonarqube/client.ts", "src/server/routes.ts",
  ...modules("src/workflow", "artifacts", "authorization", "cli", "email", "index", "limits", "offline", "orchestrator",
    "reporting", "revision", "schedule", "stages", "store", "types"),
  ...modules("src/workflow/tests", "crash-worker", "fixtures", "revision-fixture")
];

function layout(extraSupport: string[], extraTests: string[]) {
  const tests = Object.freeze([...regressionFiles, ...extraTests].sort(comparePaths));
  const definitions = Object.freeze([...support, ...extraSupport, ...tests].sort(comparePaths));
  const compiler = Object.freeze([...backendSources, ...definitions].filter(path =>
    path.endsWith(".ts") && !path.startsWith("docker/")).sort(comparePaths));
  return Object.freeze({ tests, definitions, compiler });
}

// Only exact reviewed historical commits select older layouts. Never infer one from missing files.
const merged = layout([], []);
const controlledSupport = [
  "src/agents/quality-verifier/project/backend-image.ts",
  ...modules("src/agents/quality-verifier/sonar", "controlled", "transport")
];
const controlledTests = [
  "src/agents/quality-verifier/project/tests/backend-image.test.ts",
  "src/agents/quality-verifier/sonar/tests/controlled.test.ts"
];
const controlled = layout(controlledSupport, controlledTests);
const stagingSupport = [...controlledSupport, "src/agents/quality-verifier/project/backend-staging.ts"];
const stagingTests = [...controlledTests, "src/agents/quality-verifier/project/tests/backend-staging.test.ts"];
const staged = layout(stagingSupport, stagingTests);
const baselineSupport = [...stagingSupport, "src/agents/quality-verifier/sonar/baseline.ts"];
const baselineTests = [...stagingTests, "src/agents/quality-verifier/sonar/tests/baseline.test.ts"];
const baseline = layout(baselineSupport, baselineTests);
const handoffSupport = [...baselineSupport, ...modules("src/agents/quality-verifier/project", "backend-evidence", "backend-execution"),
  "src/agents/quality-verifier/sonar/handoff.ts"];
const handoffTests = [...baselineTests, "src/agents/quality-verifier/project/tests/backend-evidence.test.ts"];
const handoff = layout(handoffSupport, handoffTests);
const providerTests = [...handoffTests, "src/agents/quality-verifier/project/tests/backend-baseline.test.ts"];
const provider = layout(handoffSupport, providerTests);
const sonarSupport = modules("src/agents/quality-verifier/sonar", "authorization", "claims");
const runnerSupport = [...handoffSupport,
  ...modules("src/agents/quality-verifier/project", "backend-reporter", "backend-runner", "backend-supervisor"),
  ...modules("src/agents/quality-verifier/project/tests", "runner-cases", "runner-child")];
const runnerTests = [...providerTests, "src/agents/quality-verifier/project/tests/backend-runner.test.ts"];
// The two merge parents independently extended the provider layout.
const permissions = layout([...handoffSupport, ...sonarSupport], providerTests);
const runner = layout(runnerSupport, runnerTests);
const current = layout([...runnerSupport, ...sonarSupport], runnerTests);
export const { tests: backendTests, definitions } = current;

export function backendInventory(baseCommit: string) {
  if (typeof baseCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) {
    throw new TypeError("Invalid reviewed backend revision.");
  }
  if (baseCommit === "504563d47a25449b6ac62be4c8d52d075e3a9c33") return merged;
  if (baseCommit === "3f631448b02bd46bc4a58c09cd03c2a371cfbcf7") return controlled;
  if (baseCommit === "5d9ec8dd4873ec61eab28409b4b1b93f000a6b01") return staged;
  if (baseCommit === "9589a7e6e06f4cb64e35d7e5bed9958e59ffe739") return baseline;
  if (baseCommit === "fb43a15bfd0a09ec9dff9675dc97eb02fd86aa0d") return handoff;
  if (baseCommit === "e9d5d7639c5bedfe19ca533cc29426452e2919bb") return provider;
  if (baseCommit === "bde44ede984955fc7df841f32cf5c92c53d08385") return permissions;
  if (baseCommit === "c38fe8f50b558a9fff3a90305b3f3b5b74c13597") return runner;
  return current;
}

// Independent observations are comparisons only. Never promote discovery into the allowlist.
export function validateBackendInventory(baseCommit: string, compiler: readonly string[], tests: readonly string[]) {
  const expected = backendInventory(baseCommit);
  const matches = (actual: readonly string[], paths: readonly string[]) => Array.isArray(actual) &&
    actual.length === paths.length && Object.getPrototypeOf(actual) === Array.prototype &&
    Reflect.ownKeys(actual).length === paths.length + 1 && actual.every(path => typeof path === "string") &&
    isDeepStrictEqual([...actual].sort(comparePaths), paths);
  if (!matches(compiler, expected.compiler) || !matches(tests, expected.tests)) {
    throw new TypeError("Unreviewed backend compiler or regression inventory.");
  }
}
