import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { validateSonarConfiguration, type SonarOptions } from "../../integrations/sonarqube/client.js";
import { ScanError } from "../../integrations/sonarqube/findings.js";

export async function runCommand(args: string[], transport?: SonarOptions["transport"], output: Pick<Console, "log" | "error"> = console) {
  const [branch, baseCommit] = args;
  if (branch === "--check-config" && args.length === 1) {
    try {
      validateSonarConfiguration(transport ? transport.env : process.env);
      output.log("SonarQube configuration format is valid (offline). Authentication was not checked.");
      return 0;
    } catch (error) {
      output.error(error instanceof ScanError ? error.message : "Unable to validate SonarQube configuration.");
      return 1;
    }
  }
  if (args.length !== 2 || args.some(arg => !arg.trim() || arg.startsWith("-"))) {
    output.error("Usage: node --import tsx src/agents/repository-scanner/cli.ts --check-config | <branch> <full-commit-sha>");
    return 1;
  }

  // Only the positional scan command needs the Omega scanner.
  const { createRepositoryScanner } = await import("./index.js");
  let exitCode = 0;
  const scan = createRepositoryScanner({
    branch, transport,
    onEvent: event => output.error(JSON.stringify(event)),
    onEvidence(evidence) {
      output.error(JSON.stringify({ scanEvidence: evidence }));
      if (evidence.verification === "unverified") exitCode = 2;
    }
  });
  try {
    const result = await scan({
      workflowId: "repository-scanner", workflowRunId: randomUUID(), traceId: randomUUID(),
      repository: basename(process.cwd()), baseCommit, startedAt: new Date().toISOString()
    });
    output.log(JSON.stringify(result));
    return exitCode;
  } catch {
    // The scanner already emitted a sanitized failure event; do not log a raw exception.
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runCommand(process.argv.slice(2));
}
