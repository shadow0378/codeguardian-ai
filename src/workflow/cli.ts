import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";
import { isDeepStrictEqual } from "node:util";
import { readConfig } from "../integrations/email/config.js";
import { inspectWorkflow, resumeWorkflow, startWorkflow, type WorkflowEmail } from "./index.js";

const [command, ...args] = process.argv.slice(2);
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
const { signal } = controller;

// Only an explicit operator flag on this live invocation supplies a grant. Pin both
// the logical ID and the configured mailboxes here, before the workflow can run.
function approvedEmail(id: string): WorkflowEmail {
  try { loadEnvFile(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const config = readConfig(process.env);
  const approved = typeof config === "string" ? [] : config.recipients;
  return { approve: ({ run, recipients }) => run.workflowRunId === id && isDeepStrictEqual(approved, recipients) };
}

async function main() {
  const approve = (command === "live" || command === "resume") && args.at(-1) === "--approve-email";
  if (approve) args.pop();
  if (command === "status" && args.length === 1) return inspectWorkflow(args[0]);
  if (command === "resume" && args.length === 1) {
    const prior = await inspectWorkflow(args[0]);
    const options = prior.mode === "offline" ? (await import("./offline.js")).offlineDemo() : { mode: "live" as const };
    if (approve && prior.mode !== "live") throw new Error("usage");
    return resumeWorkflow(args[0], { ...options, signal, email: approve ? approvedEmail(args[0]) : undefined });
  }
  if (command === "live" && args.length === 3) {
    const [repository, branch, baseCommit] = args;
    const id = randomUUID();
    console.error(`Live run: ${id}`);
    // Sonar credentials authorize a read, not a repair. No local checkout or model grants here.
    const email = approve ? approvedEmail(id) : undefined;
    return startWorkflow({ repository, branch, baseCommit }, { mode: "live", signal, email }, id);
  }
  if ((command === "offline" || command === "interrupt") && !args.length) {
    const { offlineDemo, demoTarget } = await import("./offline.js");
    const id = randomUUID();
    console.error(`Offline run: ${id}`);
    return startWorkflow(demoTarget, {
      ...offlineDemo(), signal,
      async onCheckpoint(stage) {
        if (command === "interrupt" && stage === "repair") {
          // Deliberately exit without unwinding finally blocks. Only the durable run ID goes to stdout.
          await new Promise<void>((resolve, reject) => {
            process.stdout.write(`${id}\n`, error => error ? reject(error) : resolve());
          });
          process.exit(75);
        }
      }
    }, id);
  }
  throw new Error("usage");
}

try {
  const result = await main();
  console.log(JSON.stringify(result));
  if (command !== "status" && result.status !== "succeeded") process.exitCode = result.status === "partial" ? 2 : 1;
} catch (error) {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code && ["EACCES", "EPERM", "EBUSY", "ENOENT", "EEXIST", "ENOSPC"].includes(code)) {
    console.error(`Run storage error: ${code}`);
  }
  console.error(error instanceof Error && error.message === "usage"
    ? "Usage: cli.ts offline | interrupt | live <owner/repo> <branch> <sha> [--approve-email] | status <id> | resume <id> [--approve-email]"
    : "Unable to complete the workflow. Check the run ID, checkpoint, artifacts and exclusive access.");
  process.exitCode = 1;
}
