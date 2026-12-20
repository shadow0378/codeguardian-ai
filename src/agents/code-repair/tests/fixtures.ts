import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { MaintenanceTask, TaskInput } from "../../../types.js";
import type { ScanEvidence } from "../../repository-scanner/index.js";
import { parseIntObjective } from "../../parse-int-policy.js";
import { fileWorkspace, sha256, type RepairWorkspace } from "../index.js";

export const sample = "See teh guide.\r\n";

export function taskInput(filePath = "docs/guide.md", objective = "Fix documentation typo", line?: number): TaskInput {
  const now = new Date().toISOString();
  const task: MaintenanceTask = {
    taskId: randomUUID(), retryCount: 0, maxRetries: 2, status: "pending", objective,
    createdAt: now, updatedAt: now,
    issue: {
      issueId: randomUUID(), severity: "low", description: `Maintenance finding: ${objective}`,
      detectedAt: now, filePath, ...(line === undefined ? {} : { line })
    }
  };
  return {
    run: {
      workflowId: "night-shift", workflowRunId: randomUUID(), traceId: randomUUID(),
      repository: "binary-bandits/sample", baseCommit: "0123456789abcdef0123456789abcdef01234567", startedAt: now
    }, task
  };
}

export function snapshot(authorised: TaskInput, source: string | Uint8Array = sample): RepairWorkspace {
  const bytes = Buffer.from(source);
  return { authorised, baseHash: sha256(bytes), async read() { return bytes; } };
}

export function parseIntFixture(source: string, line = 1, path = "src/number.ts") {
  const { run, task } = taskInput(path, parseIntObjective, line);
  const issue = { ...task.issue, description: "Prefer Number.parseInt over parseInt." };
  const input = { run, task: { ...task, issue } };
  const offlineFixtureEvidence = {
    run, verification: "verified", revision: run.baseCommit, analyzedAt: run.startedAt, branch: "fixture",
    findings: [{ issue, key: "number", severity: "MINOR", rule: "typescript:S7773" }]
  } satisfies ScanEvidence;
  return { input, workspace: snapshot(input, source), offlineFixtureEvidence };
}

// Only fixed fixture paths are written. Untrusted task paths never reach fixture setup.
export async function withSample<T>(run: (data: {
  root: string; file: string; input: TaskInput; workspace: RepairWorkspace;
}) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "codeguardian-repair-"));
  try {
    const file = join(root, "docs", "guide.md");
    await mkdir(dirname(file));
    await writeFile(file, sample, { flag: "wx" });
    const input = taskInput("docs/guide.md", "Fix documentation typo", 1);
    return await run({ root, file, input, workspace: fileWorkspace(root, input, sha256(sample)) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
