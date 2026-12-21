import { unifiedDiff } from "@future-agi/omega-core";
import { sha256 } from "../../../code-repair/workspace.js";
import { bindSourcePair } from "../../shared/binding.js";
import { createSourceManifest } from "../../shared/manifest.js";
import { prepareMockAcquisition, type MockAcquisitionInput, type MockApproval } from "../acquisition.js";
import { prepareMockBinding } from "../binding.js";
import type { MockAnalysis, MockPlan } from "../evidence.js";
import { createMockAcquirer, type MockClock, type MockCommand, type MockProvider, type MockReply } from "../lifecycle.js";
import { fixture } from "./fixtures.js";

// Test-only clock: advance logical time without sleeping, including during a hung response.
class Clock implements MockClock {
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
