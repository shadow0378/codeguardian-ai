import assert from "node:assert/strict";
import { unifiedDiff } from "@future-agi/omega-core";
import { sha256 } from "../../../code-repair/workspace.js";
import { bindSourcePair } from "../../shared/binding.js";
import { createSourceManifest } from "../../shared/manifest.js";
import { prepareMockAcquisition, type MockAcquisitionInput, type MockApproval } from "../acquisition.js";
import { prepareMockBinding } from "../binding.js";
import type { MockAnalysis, MockPlan } from "../evidence.js";
import { createMockAcquirer, type MockClock, type MockCommand, type MockProvider, type MockReply } from "../lifecycle.js";
import { createMockScannerAcquirer, type MockMainSnapshot, type MockScannerProvider } from "../main-context.js";
import { prepareScannerPair, verificationDestination } from "../scanner.js";
import { fixture } from "./fixtures.js";

// Test-only clock: advance logical time without sleeping, including during a hung response.
export class Clock implements MockClock {
  private readonly alarms = new Map<AbortController, number>();
  constructor(public time: number) {}
  now() { return this.time; }
  until(end: number) {
    const controller = new AbortController();
    this.alarms.set(controller, end);
    return controller.signal;
  }
  advance(time: number) {
    this.time = time;
    for (const [controller, end] of this.alarms) if (time >= end) controller.abort();
  }
}

export function simulation(context?: MockPlan["destination"]["context"], runId?: string) {
  const { plan: template, pair } = fixture(context);
  const filePath = template.original.filePath;
  const inventory = [filePath, "README.md"];
  const before = "// synthetic\n\nconst n = parseInt('1', 10);\n";
  const after = before.replace("parseInt", "Number.parseInt");
  function source(text: string) {
    const files = [{ path: filePath, bytes: Buffer.from(text) }, { path: "README.md", bytes: Buffer.from("fixture") }];
    return { files, manifest: createSourceManifest(inventory, files) };
  }
  const baseline = source(before);
  const candidate = source(after);
  const { repository, baseCommit, taskId, retryCount } = template.target;
  const workflowRunId = runId ?? template.target.workflowRunId;
  const patch = `${unifiedDiff(filePath, before, after)}\n`;
  const patchRef = `patch:sha256:${sha256(JSON.stringify([workflowRunId, taskId, retryCount, baseCommit, sha256(before), patch]))}`;
  const target = { ...template.target, workflowRunId, patchRef, baselineDigest: baseline.manifest.digest, candidateDigest: candidate.manifest.digest };
  const plan = { ...template, target, baselineHash: sha256(before), candidateHash: sha256(after) };
  const prepared = prepareMockBinding(plan)!;
  const binding = bindSourcePair({ repository, baseCommit, workflowRunId, taskId, retryCount, patchRef, filePath,
    policyDigest: prepared.binding.policyDigest }, inventory, baseline.files, candidate.files);
  const input: MockAcquisitionInput = { plan, project: { ...pair.project, binding: prepared.binding }, inventory,
    baseline, candidate, binding, authorizationRef: sha256("synthetic approval ref") };
  const request = prepareMockAcquisition(input)!;
  const approval: MockApproval = { kind: "mock-sonar-approval/v1", authorizationRef: input.authorizationRef,
    requestDigest: request.digest, expiresAt: Date.parse(plan.asOf) };
  const clock = new Clock(Date.parse(plan.windowStart));
  const calls: MockCommand[] = [];
  const observations: Record<MockAnalysis["phase"], MockAnalysis> = {
    baseline: { ...pair.baseline, bindingDigest: prepared.digest, treeDigest: target.baselineDigest, fileHash: plan.baselineHash },
    candidate: { ...pair.candidate, bindingDigest: prepared.digest, treeDigest: target.candidateDigest, fileHash: plan.candidateHash }
  };
  const provider: MockProvider = {
    kind: "simulated-sonar-provider/v1",
    async respond({ phase, operationDigest, action }) {
      const analysis = observations[phase];
      const { taskId, analysisId } = pair[phase];
      if (action === "submit") return { operationDigest, status: "submitted", taskId };
      if (action === "poll") {
        clock.advance(Date.parse(pair[phase].completedAt));
        return { operationDigest, status: "completed", taskId, analysisId };
      }
      return { operationDigest, status: "evidence", analysis };
    }
  };
  const run = createMockAcquirer({ kind: provider.kind, respond(command, signal): Promise<MockReply> {
    calls.push(command);
    return provider.respond(command, signal);
  } }, clock);
  return { input, approval, request, run, provider, observations, calls, clock };
}

export const pins = { scannerDigest: sha256("fixture scanner"), settingsDigest: sha256("fixture settings") };

export function scannerFixture(runId?: string) {
  const fixture = simulation({ kind: "branch", id: "main" }, runId);
  const initial = fixture.input;
  const repository = "shadow0378/codeguardian-ai";
  const original = { ...initial.plan.original, organization: "shadow0378", project: "shadow0378_codeguardian-ai" };
  const destination = verificationDestination(pins, initial.baseline.manifest.inventoryDigest);
  const target = { ...initial.plan.target, repository };
  const plan = { ...initial.plan, target, original, destination };
  const prepared = prepareMockBinding(plan)!;
  const { baseCommit, workflowRunId, taskId, retryCount, patchRef, policyDigest } = prepared.binding;
  const binding = bindSourcePair({ repository, baseCommit, workflowRunId, taskId, retryCount, patchRef, policyDigest,
    filePath: original.filePath }, initial.inventory, initial.baseline.files, initial.candidate.files);
  const input = { ...initial, plan, binding, project: { ...initial.project, binding: prepared.binding } };
  const pair = prepareScannerPair(input, pins)!;
  const approval = { ...fixture.approval, requestDigest: pair.requestDigest };
  const { provider, clock, observations } = fixture;
  function snapshot(phase: MockAnalysis["phase"]): MockMainSnapshot {
    const analysis = observations[phase];
    Object.assign(analysis, { destination: structuredClone(destination), bindingDigest: prepared.digest });
    return { kind: "mock-main-snapshot/v1", inputDigest: pair[phase].digest, scannerTaskId: analysis.taskId,
      previousAnalysisId: phase === "baseline" ? null : observations.baseline.analysisId,
      headBeforeRead: analysis.analysisId, headAfterRead: analysis.analysisId, issuesAnalysisId: analysis.analysisId,
      gateAnalysisId: analysis.analysisId, scope: "overall", targetMatches: 1, capturedAt: analysis.completedAt };
  }
  const snapshots = { baseline: snapshot("baseline"), candidate: snapshot("candidate") };
  const calls: MockCommand[] = [];
  const simulated: MockScannerProvider = {
    kind: "simulated-main-scanner/v1",
    async respond(command, descriptor, signal) {
      calls.push(command);
      assert.deepEqual(descriptor, pair[command.phase]);
      const reply = await provider.respond(command, signal);
      return reply.status === "evidence" ? { ...reply, snapshot: snapshots[command.phase] } : reply;
    }
  };
  const run = createMockScannerAcquirer(simulated, clock);
  return { input, pair, approval, observations, snapshots, calls, run, simulated, clock };
}
