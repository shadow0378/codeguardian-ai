import { sha256 } from "../agents/code-repair/index.js";
import { analysis, branch, branches, history, offline, page, project, run } from "../integrations/sonarqube/fixtures/analysis.js";
import type { Target, WorkflowOptions } from "./types.js";

// Deliberately synthetic and isolated. No live mode imports this fixture or authorizes a checkout.
export const demoTarget: Target = { repository: "offline/codeguardian-demo", branch, baseCommit: run.baseCommit };
export const demoFinding = {
  key: "demo-extra-semicolon", rule: "typescript:S1116", component: `${project}:value.ts`,
  message: "Extra semicolon", severity: "MINOR", line: 1, creationDate: analysis.date
};
const original = "const value: number = 1;;\n";
const corrected = "const value: number = 1;\n";

export function offlineDemo(): Extract<WorkflowOptions, { mode: "offline" }> {
  const { transport } = offline(branches, history, page([demoFinding]), branches, history);
  return {
    mode: "offline", transport,
    async authorize(input) {
      if (input.run.repository !== demoTarget.repository || input.run.baseCommit !== demoTarget.baseCommit ||
          input.task.issue.filePath !== "value.ts" || input.task.issue.line !== 1 ||
          input.task.objective !== "Remove redundant empty TypeScript statement") return;
      return {
        workspace: { authorised: input, baseHash: sha256(original), async read() { return Buffer.from(original); } },
        tests: [file => file.path === "value.ts" && file.text === corrected]
      };
    }
  };
}
