import assert from "node:assert/strict";
import test from "node:test";
import type { AgentInput } from "../../../types.js";
import { branch, bug, offline, page, run, smell } from "../../../integrations/sonarqube/fixtures/analysis.js";
import { createCodeRepairAgent } from "../../code-repair/index.js";
import { sample, snapshot } from "../../code-repair/tests/fixtures.js";
import { createRepositoryScanner, type ScanEvidence } from "../../repository-scanner/index.js";
import { createTaskPlanner, type PlanningReport } from "../index.js";
import { harness, issue, repairExample, scanOffline } from "./fixtures.js";

test("neither original Sonar fixture is a supported repair", async () => {
  const { scan, evidence } = await scanOffline([smell, bug]);
  const reports: PlanningReport[] = [];
  assert.equal(scan.issues.length, 2);
  const plan = createTaskPlanner({ evidence, onReport(report) { reports.push(report); } });
  assert.deepEqual(await plan(scan), []);
  assert.deepEqual(reports[0].decisions.map(item => item.code), ["UNSUPPORTED", "REVIEW"]);
  assert.deepEqual(reports[0].decisions.map(item => item.issue.description), [smell.message, bug.message]);
});

test("Agent 3's existing typo fixture passes through the real offline scanner and planner into a separately granted preview", async () => {
  const { scan, evidence } = await scanOffline([repairExample()]);
  const reports: PlanningReport[] = [];
  const plan = createTaskPlanner({ evidence, trustedLegacyDiagnostics: true, onReport(report) { reports.push(report); } });
  const tasks = await plan(scan);
  assert.equal(tasks.length, 1);
  const input: AgentInput<"code-repair"> = { run: reports[0].run, task: tasks[0] };
  assert.deepEqual(input.run, scan.run);
  assert.deepEqual(input.task.issue, scan.issues[0]);
  assert.equal(input.task.objective, "Fix documentation typo");

  // The test host supplies the grant and isolated snapshot, never the planner.
  const restricted = snapshot({ ...input, task: { ...input.task, status: "waiting" } });
  const denied = await createCodeRepairAgent({ workspace: restricted, dryRun: true })(input);
  assert.equal(denied.outcome.status, "failed");
  assert.equal(denied.outcome.error.code, "UNAUTHORISED_TASK");
  const repair = createCodeRepairAgent({ workspace: snapshot(input, sample), dryRun: true });
  const result = await repair(input);
  assert.equal(result.taskId, input.task.taskId);
  assert.equal(result.outcome.status, "succeeded");
  assert.match(result.outcome.change.patchRef, /^preview:sha256:/);
  assert.match(repair.resolvePatch(result.outcome.change.patchRef)!, /\+See the guide\./);
});

test("each other allowed objective reaches Agent 3's actual strategy, not just its schema", async () => {
  for (const [filePath, description, before, expected] of [
    ["main.ts", "Remove redundant empty statement", "const n = 1;;\n", "+const n = 1;\n"],
    ["main.ts", "Trim trailing whitespace", "const n = 1;  \n", "+const n = 1;\n"],
    ["guide.md", "Remove trailing whitespace.", "Read this. \n", "+Read this.\n"],
    ["guide.txt", "Trim trailing whitespace", "Example  \n", "+Example\n"]
  ]) {
    const { scan, plan } = harness([issue(1, { filePath, description })]);
    const [task] = await plan(scan);
    const input = { run, task };
    const repair = createCodeRepairAgent({ workspace: snapshot(input, before), dryRun: true });
    const { outcome } = await repair(input);
    assert.equal(outcome.status, "succeeded");
    assert.ok(repair.resolvePatch(outcome.change.patchRef)?.includes(expected));
  }
});

test("only exact TypeScript rules and scoped paths can select a repair regardless of message language", async () => {
  const rows = [
    { rule: "typescript:S1131", path: "a.ts", message: "Whitespace at end of line" },
    { rule: "typescript:S1116", path: "b.ts", message: "Extra semicolon" },
    { rule: "typescript:S7773", path: "c.ts", message: "Trim trailing whitespace" },
    { rule: "javascript:S1116", path: "d.ts", message: "Remove this empty statement" },
    { rule: "typescript:S1131", path: "a.md", message: "Trim trailing whitespace" },
    { rule: undefined, path: "e.ts", message: "Trim trailing whitespace" },
    { rule: "typescript:S1116", path: "secrets.ts", message: "Extra semicolon" }
  ].map(({ path, rule, message }, i) => ({
    ...smell, key: `offline-${i}`, rule, message, component: `${smell.project}:${path}`
  }));
  const { scan, evidence } = await scanOffline(rows);
  const reports: PlanningReport[] = [];
  const plan = createTaskPlanner({ evidence, onReport(report) { reports.push(report); } });
  const tasks = await plan(scan);
  assert.deepEqual(tasks.map(task => [task.issue.filePath, task.objective]), [
    ["a.ts", "Trim trailing whitespace"], ["b.ts", "Remove redundant empty TypeScript statement"]
  ]);
  assert.equal(reports[0].decisions.filter(item => item.code === "UNSUPPORTED").length, 4);
  assert.equal(reports[0].decisions.find(item => item.issue.filePath === "secrets.ts")?.code, "PROTECTED_PATH");
  // Even trusted legacy input cannot override an explicit unsupported rule with familiar text.
  const legacy = createTaskPlanner({ evidence, trustedLegacyDiagnostics: true, onReport() {} });
  assert.deepEqual(await legacy({ run, issues: [scan.issues[2]] }), []);
});

test("S7773 requires the exact rule, parseInt diagnostic, eligible path, severity, line and verified issue", async () => {
  const finding = { ...smell, rule: "typescript:S7773", message: "Prefer Number.parseInt over parseInt." };
  const rows = [
    finding, { ...finding, rule: undefined }, { ...finding, rule: "javascript:S7773" },
    { ...finding, message: "Prefer Number.parseFloat over parseFloat." },
    { ...finding, message: `${finding.message} Do something else.` },
    { ...finding, component: `${smell.project}:guide.md` }, { ...finding, component: `${smell.project}:auth.ts` },
    { ...finding, component: `${smell.project}:types.d.ts` }, { ...finding, severity: "CRITICAL" },
    { ...finding, line: undefined }
  ].map((row, index) => ({ ...row, key: `number-${index}` }));
  const { scan, evidence } = await scanOffline(rows);
  const reports: PlanningReport[] = [];
  const plan = createTaskPlanner({ evidence, trustedLegacyDiagnostics: true, onReport(report) { reports.push(report); } });
  const tasks = await plan(scan);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].issue, scan.issues[0]);
  assert.equal(tasks[0].objective, "typescript:S7773: Qualify global parseInt as Number.parseInt");
  assert.deepEqual(reports[0].decisions.map(item => item.code), [
    "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "UNSUPPORTED", "PROTECTED_PATH",
    "UNSUPPORTED_FILE", "REVIEW", "MISSING_LINE", "PLANNED"
  ]);
  assert.equal(evidence.verification, "verified");
  const conflict = { ...evidence.findings[0], rule: "typescript:S1116" };
  for (const source of [{ ...evidence, revision: "b".repeat(40) },
    { ...evidence, findings: [...evidence.findings, conflict] }]) {
    assert.deepEqual(await createTaskPlanner({ evidence: source, onReport() {} })(scan), []);
  }
});

test("a rule cannot bypass the revision, exact issue or unambiguous evidence checks", async () => {
  const { scan, evidence } = await scanOffline([{ ...smell, rule: "typescript:S1116" }]);
  assert.equal(evidence.verification, "verified");
  const stale = createTaskPlanner({ evidence: { ...evidence, revision: "b".repeat(40) }, onReport() {} });
  assert.deepEqual(await stale(scan), []);
  const conflicting = { ...evidence.findings[0], rule: "typescript:S1131" };
  const ambiguous = createTaskPlanner({ evidence: { ...evidence, findings: [...evidence.findings, conflicting] }, onReport() {} });
  assert.deepEqual(await ambiguous(scan), []);
  const plan = createTaskPlanner({ evidence, onReport() {} });
  assert.deepEqual(await plan({ run, issues: [{ ...scan.issues[0], line: 10 }] }), []);
});

test("a short branch without a commit retains findings from the scanner's separate reporting channel", async () => {
  const short = { branches: [{ name: branch, type: "SHORT", analysisDate: run.startedAt }] };
  let evidence: ScanEvidence | undefined;
  const scan = await createRepositoryScanner({
    ...offline(short, page([smell]), short), onEvent() {}, onEvidence(value) { evidence = value; }
  })(run);
  assert.deepEqual(scan.issues, []);
  const { plan, events, reports } = harness([], { evidence });
  assert.deepEqual(await plan(scan), []);
  assert.equal(events.at(-1)?.status, "waiting");
  assert.equal(reports[0].decisions[0].code, "UNVERIFIED");
  assert.equal(reports[0].decisions[0].issue.description, smell.message);
  assert.equal(reports[0].errors[0].code, "UNVERIFIED");
});

test("missing evidence, blank SHA, stale SHA and cross-run evidence cannot create tasks", async () => {
  const finding = issue(1);
  const { evidence, scan } = harness([finding]);
  assert.equal(evidence.verification, "verified");
  const noEvidence = harness([finding], { evidence: undefined });
  assert.deepEqual(await noEvidence.plan(scan), []);
  assert.equal(noEvidence.reports[0].errors[0].code, "UNVERIFIED");
  const stale = harness([finding], { evidence: { ...evidence, revision: "b".repeat(40) } });
  assert.deepEqual(await stale.plan(scan), []);
  assert.equal(stale.reports[0].decisions[0].code, "STALE");
  const active = harness([finding]);
  for (const change of [{ baseCommit: "" }, { baseCommit: "abc" }, { traceId: "other" },
    { workflowRunId: "other" }, { workflowId: "other" }, { repository: "elsewhere" }, { baseCommit: "c".repeat(40) }]) {
    assert.deepEqual(await active.plan({ run: { ...run, ...change }, issues: [finding] }), []);
    assert.equal(active.events.at(-1)?.status, "waiting");
  }
  assert.equal((await active.plan(scan)).length, 1);
});

test("forged findings, conflicting issue identifiers and changed fields are not covered by a verified SHA", async () => {
  const original = issue(1);
  const altered = { ...original, filePath: "other.ts" };
  const { plan, reports } = harness([original]);
  assert.deepEqual(await plan({ run, issues: [original, altered, issue(2)] }), []);
  assert.ok(reports[0].decisions.every(item => item.code === "UNCONFIRMED"));
  assert.deepEqual(await plan({ run, issues: [altered] }), []);
  const conflicting = harness([original, altered]);
  assert.deepEqual(await conflicting.plan({ run, issues: [original] }), []);
});
