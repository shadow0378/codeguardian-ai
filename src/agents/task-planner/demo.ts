import { bug, smell } from "../../integrations/sonarqube/fixtures/analysis.js";
import { createTaskPlanner } from "./index.js";
import { repairExample, scanOffline } from "./tests/fixtures.js";

// Offline only. Keep the two original scanner examples distinct from the repair contract example.
for (const [label, rows, trustedLegacyDiagnostics] of [
  ["Agent 1 fixtures (unsupported by Agent 3)", [smell, bug], false],
  ["Agent 3 documentation fixture (not an observed SonarQube finding)", [repairExample()], true]
] as const) {
  const { scan, evidence } = await scanOffline([...rows]);
  const plan = createTaskPlanner({
    evidence, trustedLegacyDiagnostics,
    onEvent: event => console.error(JSON.stringify(event)),
    onReport: report => console.log(JSON.stringify({ label, decisions: report.decisions }, null, 2))
  });
  const tasks = await plan(scan);
  console.log(JSON.stringify({ tasks }, null, 2));
}
