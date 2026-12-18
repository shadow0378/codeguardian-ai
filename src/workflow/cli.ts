import { randomUUID } from "node:crypto";
import { inspectWorkflow, resumeWorkflow, startWorkflow } from "./index.js";

const [command, ...args] = process.argv.slice(2);
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
const { signal } = controller;

async function main() {
  if (command === "status" && args.length === 1) return inspectWorkflow(args[0]);
  if (command === "resume" && args.length === 1) {
    const prior = await inspectWorkflow(args[0]);
    const options = prior.mode === "offline" ? (await import("./offline.js")).offlineDemo() : { mode: "live" as const };
    return resumeWorkflow(args[0], { ...options, signal });
  }
  if (command === "live" && args.length === 3) {
    const [repository, branch, baseCommit] = args;
    const id = randomUUID();
    console.error(`Live run: ${id}`);
    // Sonar credentials authorize a read, not a repair. No local checkout or model grants here.
    return startWorkflow({ repository, branch, baseCommit }, { mode: "live", signal }, id);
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
    ? "Usage: cli.ts offline | interrupt | live <owner/repo> <branch> <sha> | status <id> | resume <id>"
    : "Unable to complete the workflow. Check the run ID, checkpoint, artifacts and exclusive access.");
  process.exitCode = 1;
}
