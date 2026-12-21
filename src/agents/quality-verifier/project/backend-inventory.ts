import { compareDigests as comparePaths } from "./policy.js";

// Reviewed a631284 input shape. No globs, checkout enumeration or candidate-supplied paths.
// A different layout requires a new review, including any new tests in this directory.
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

export const backendTests = Object.freeze([
  ...modules("src/agents/code-repair/tests", "agent.test", "omega.test", "parse-int.test", "workspace.test"),
  ...modules("src/agents/morning-report/tests", "agent.test", "channels.test", "integration.test"),
  ...modules("src/agents/quality-verifier/project/tests", "comparison.test", "docker.test", "executor.test"),
  ...modules("src/agents/quality-verifier/shared/tests", "binding.test", "manifest.test"),
  ...modules("src/agents/quality-verifier/sonar/tests", "binding.test", "policy.test"),
  ...modules("src/agents/quality-verifier/tests", "agent.test", "candidate.test", "integration.test", "parse-int.test"),
  ...modules("src/agents/repository-scanner", "cli.test", "scanner.test"),
  ...modules("src/agents/task-planner/tests", "agent.test", "handoff.test", "omega.test"),
  ...modules("src/integrations/email/tests", "cli.test", "config.test", "delivery.test", "digest.test", "persisted.test", "records.test"),
  "src/integrations/four-agents.test.ts", "src/integrations/sonarqube/client.test.ts",
  ...modules("src/server/tests", "http.test", "reporting.test", "storage.test"),
  ...modules("src/workflow/tests", "authorization.test", "email.test", "recovery.test", "revision-recovery.test", "revision.test", "workflow.test")
].sort(comparePaths));

export const dependencies = Object.freeze(["package-lock.json", "package.json"]);

// Required, but never shared source, repair input or test discovery. The trusted host
// pins each exact blob separately; D2 checks identity only and does not export it.
export const definitions = Object.freeze([
  ...backendTests, "tsconfig.json", "omega.agent.json", "quickstart.ts", "skills.ts", "tools.ts",
  ...modules("scripts", "check-scaffold", "prepare-verification"),
  "docker/verification/Dockerfile", "docker/verification/number.test.ts",
  "docker/verification/reporter.mjs", "docker/verification/runner.mjs",
  "src/agents/code-repair/tests/fixtures.ts", "src/agents/morning-report/tests/fixtures.ts",
  ...modules("src/agents/quality-verifier/project/tests", "docker-fixture", "docker.integration", "fake-engine", "fixtures"),
  "src/agents/quality-verifier/shared/tests/fixtures.ts", "src/agents/quality-verifier/sonar/tests/fixtures.ts",
  "src/agents/quality-verifier/tests/fixtures.ts", "src/agents/task-planner/tests/fixtures.ts",
  ...modules("src/integrations/email/tests", "claim-worker", "fixtures"),
  "src/integrations/sonarqube/fixtures/analysis.ts", "src/server/tests/fixtures.ts",
  // Protected workflow paths and modules matching the shared sensitive-text guard
  // are mandatory trusted inputs, not exceptions to checkPath or decodeSnapshot.
  "src/integrations/sonarqube/client.ts", "src/server/routes.ts",
  ...modules("src/workflow", "artifacts", "authorization", "cli", "email", "index", "limits", "offline", "orchestrator",
    "reporting", "revision", "schedule", "stages", "store", "types"),
  ...modules("src/workflow/tests", "crash-worker", "fixtures", "revision-fixture")
].sort(comparePaths));
