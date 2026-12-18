import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AgentWorkflowRunner, OmegaRuntime, type ToolRegistry } from "@future-agi/omega-core";
import type { AgentExecutionEvent, AgentInput, AgentOutput, TaskInput } from "../types.js";
import { createRepositoryScanner, type ScanEvidence } from "../agents/repository-scanner/index.js";
import { createTaskPlanner, type PlanningReport } from "../agents/task-planner/index.js";
import { codeRepairRegistry, createCodeRepairAgent, fileWorkspace, sha256 } from "../agents/code-repair/index.js";
import { createQualityVerifier, qualityVerifierRegistry, type TrustedTest } from "../agents/quality-verifier/index.js";
import { analysis, history, offline, page, project, run } from "./sonarqube/fixtures/analysis.js";

// Offline protocol fixtures only. The revision is the fixture's synthetic analysis SHA,
// not a claim about GitHub main. The disposable repository never needs a commit.
const original = "const value: number = 1;;\n";
const corrected = "const value: number = 1;\n";
const unsupported = "const count = parseInt('42', 10);\n";
const context = { ...run, repository: "offline/phase-6-2" };
const branchList = { branches: [{ name: "main", type: "LONG", analysisDate: analysis.date }] };
const rows = [
  { key: "offline-number", rule: "typescript:S7773", component: `${project}:number.ts`,
    message: "Prefer `Number.parseInt` over `parseInt`.", severity: "MINOR", line: 1, creationDate: analysis.date },
  { key: "offline-extra-semi", rule: "typescript:S1116", component: `${project}:value.ts`,
    message: "Extra semicolon", severity: "MINOR", line: 1, creationDate: analysis.date }
];

async function planFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "codeguardian-four-agents-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", "--template=", "--initial-branch=main"], {
    cwd: root, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
  });
  // No scanner-controlled paths enter the fixture writer.
  await writeFile(join(root, "value.ts"), original, { flag: "wx" });
  await writeFile(join(root, "number.ts"), unsupported, { flag: "wx" });
  const assertOriginals = async () => {
    assert.deepEqual(await readFile(join(root, "value.ts")), Buffer.from(original));
    assert.deepEqual(await readFile(join(root, "number.ts")), Buffer.from(unsupported));
  };

  const events: AgentExecutionEvent[] = [];
  const onEvent = (event: AgentExecutionEvent) => { events.push(event); };
  const evidence: ScanEvidence[] = [];
  const reports: PlanningReport[] = [];
  const source = offline(branchList, history, page(rows), branchList, history);
  const scan = await createRepositoryScanner({
    transport: source.transport, branch: "main", onEvent, onEvidence(value) { evidence.push(value); }
  })(context);
  assert.equal(evidence[0].revision, context.baseCommit);
  assert.equal(evidence[0].verification, "verified");
  assert.deepEqual(evidence[0].findings.map(item => item.rule), rows.map(item => item.rule));
  assert.equal(scan.issues.length, 2);
  const tasks = await createTaskPlanner({
    evidence: evidence[0], onEvent, onReport(report) { reports.push(report); }
  })(scan);
  assert.deepEqual(reports[0].run, context);
  assert.deepEqual(reports[0].decisions.map(item => [item.issue.filePath, item.code]), [
    ["number.ts", "UNSUPPORTED"], ["value.ts", "PLANNED"]
  ]);
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.equal(task.objective, "Remove redundant empty TypeScript statement");
  assert.deepEqual(task.issue, scan.issues[1]);
  const input: TaskInput = { run: scan.run, task };
  // The trusted host grants just this reviewed fixture and its independently known base bytes.
  const workspace = fileWorkspace(root, input, sha256(original));
  return { input, workspace, onEvent, events, assertOriginals };
}

async function invoke<A extends "code-repair" | "quality-verifier">(agent: A, tools: ToolRegistry,
                                                                   input: AgentInput<A>): Promise<AgentOutput<A>> {
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), journal: false });
  const result = await runner.run({
    id: `offline-${agent}`, name: agent, entryNodeIds: [agent], outputNodeId: agent, edges: [],
    nodes: [{ id: agent, kind: "tool", label: agent, config: { tool: agent.replace("-", "_") } }]
  }, { input: JSON.parse(JSON.stringify(input)) });
  assert.equal(result.status, "succeeded", result.steps[0]?.error);
  const tool = result.steps[0].toolResult;
  assert.ok(tool?.ok);
  // A successful tool invocation can still carry a failed repair or verification outcome.
  return JSON.parse(JSON.stringify(tool.content));
}

test("offline scanner → planner → authorised Omega repair → independent verification preserves both source files", async t => {
  const { input, workspace, onEvent, events, assertOriginals } = await planFixture(t);
  const repair = createCodeRepairAgent({ workspace, onEvent });
  const result = await invoke("code-repair", codeRepairRegistry(repair), input);
  assert.equal(result.outcome.status, "succeeded");
  assert.equal(result.taskId, input.task.taskId);
  assert.equal(result.retryCount, 0);
  const candidate = result.outcome.change;
  assert.match(candidate.patchRef, /^patch:sha256:/);
  assert.deepEqual(candidate.changedFiles, ["value.ts"]);
  await assertOriginals();

  const verify = (test: TrustedTest) => {
    const verifier = createQualityVerifier({ workspace, candidate, resolvePatch: repair.resolvePatch, tests: [test], onEvent });
    return invoke("quality-verifier", qualityVerifierRegistry(verifier), { ...input, change: candidate });
  };
  const seen: string[] = [];
  const accepted = await verify(file => {
    seen.push(file.text);
    return file.path === "value.ts" && file.text === corrected;
  });
  assert.deepEqual(seen, [original, corrected]);
  assert.equal(accepted.outcome.status, "succeeded");
  assert.equal(accepted.patchRef, candidate.patchRef);
  assert.equal(accepted.taskId, result.taskId);
  assert.equal(accepted.retryCount, result.retryCount);
  for (const name of ["patch-integrity", "expected-change", "typescript", "automated-tests", "regression"]) {
    assert.equal(accepted.checks.find(check => check.name === name)?.status, "passed");
  }
  assert.equal(accepted.checks.find(check => check.name === "sonarqube")?.status, "skipped");
  await assertOriginals();

  // Independent negative control: this trusted test passes on the baseline only.
  const rejected = await verify(file => file.text === original);
  assert.equal(rejected.outcome.status, "failed");
  assert.equal(rejected.outcome.error.code, "REGRESSION");
  assert.equal(rejected.outcome.error.retryable, false);
  assert.equal(rejected.checks.find(check => check.name === "regression")?.status, "failed");
  assert.deepEqual(events.filter(event => event.status === "succeeded").map(event => event.step.agent),
    ["repository-scanner", "task-planner", "code-repair", "quality-verifier"]);
  assert.equal(events.at(-1)?.status, "failed");
  assert.ok(events.every(event => event.workflowRunId === context.workflowRunId && event.traceId === context.traceId));
  await assertOriginals();
});

test("a transient workspace failure consumes only the planned retry budget and never reaches verification", async t => {
  const { input, workspace, onEvent, events, assertOriginals } = await planFixture(t);
  let reads = 0;
  const repair = createCodeRepairAgent({
    onEvent,
    workspace: { ...workspace, async read() {
      reads++;
      throw Object.assign(new Error("offline transient failure"), { code: "EBUSY" });
    } }
  });
  const tools = codeRepairRegistry(repair);
  assert.equal(input.task.maxRetries, 2);
  for (let retryCount = 0; retryCount <= input.task.maxRetries; retryCount++) {
    const task = retryCount === 0 ? input.task : { ...input.task, status: "retrying" as const, retryCount };
    const result = await invoke("code-repair", tools, { run: input.run, task });
    assert.equal(result.taskId, input.task.taskId);
    assert.equal(result.retryCount, retryCount);
    assert.equal(result.outcome.status, "failed");
    assert.equal(result.outcome.error.code, "WORKSPACE_BUSY");
    assert.equal(result.outcome.error.retryable, retryCount < task.maxRetries);
  }
  const excess = await invoke("code-repair", tools, {
    run: input.run, task: { ...input.task, status: "retrying", retryCount: input.task.maxRetries + 1 }
  });
  assert.equal(excess.outcome.status, "failed");
  assert.equal(excess.outcome.error.code, "RETRY_LIMIT");
  assert.equal(reads, 3);
  assert.ok(!events.some(event => event.step.agent === "quality-verifier"));
  await assertOriginals();
});
