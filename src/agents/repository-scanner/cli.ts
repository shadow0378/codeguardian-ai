import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { createRepositoryScanner } from "./index.js";

// Live only. Supply the Git branch and full commit SHA, never a token on the command line.
const [branch, baseCommit] = process.argv.slice(2);
if (!branch || !baseCommit) {
  console.error("Usage: node --import tsx src/agents/repository-scanner/cli.ts <branch> <full-commit-sha>");
  process.exitCode = 1;
} else {
  const scan = createRepositoryScanner({
    branch,
    onEvent: event => console.error(JSON.stringify(event)),
    onEvidence(evidence) {
      console.error(JSON.stringify({ scanEvidence: evidence }));
      if (evidence.verification === "unverified") process.exitCode = 2;
    }
  });
  try {
    const result = await scan({
      workflowId: "repository-scanner", workflowRunId: randomUUID(), traceId: randomUUID(),
      repository: basename(process.cwd()), baseCommit, startedAt: new Date().toISOString()
    });
    console.log(JSON.stringify(result));
  } catch {
    // The scanner already emitted a sanitized failure event; do not log a raw exception.
    process.exitCode = 1;
  }
}
