import { isDigest } from "../project/policy.js";
import { validateSourceBinding, type SourceBinding } from "../shared/binding.js";
import { validateSourceManifest, type SourceFile, type SourceManifest } from "../shared/manifest.js";
import { canonicalDigest, fields, prepareMockBinding } from "./binding.js";
import type { MockPlan, MockProjectReceipt } from "./evidence.js";
import { validProject } from "./policy.js";

interface SourceExport {
  readonly files: readonly SourceFile[];
  readonly manifest: SourceManifest;
}

/** Host inputs only. Neither the provider nor the result receives source bytes. */
export interface MockAcquisitionInput {
  readonly plan: MockPlan;
  readonly project: MockProjectReceipt;
  readonly inventory: readonly string[];
  readonly baseline: SourceExport;
  readonly candidate: SourceExport;
  readonly binding: SourceBinding;
  readonly authorizationRef: string;
}

export interface MockAcquisitionRequest {
  readonly kind: "mock-sonar-request/v1";
  readonly source: SourceBinding;
  readonly bindingDigest: string;
  readonly destination: MockPlan["destination"];
  readonly authorizationRef: string;
  readonly windowStart: string;
  readonly deadline: string;
  readonly digest: string;
}

export interface MockApproval {
  readonly kind: "mock-sonar-approval/v1";
  readonly authorizationRef: string;
  readonly requestDigest: string;
  readonly expiresAt: number;
}

/** This profile explicitly requires shared v1 manifests as both tree identities, never synthetic Docker hashes. */
export function prepareMockAcquisition(input: MockAcquisitionInput): MockAcquisitionRequest | undefined {
  try {
    if (!fields(input, "plan", "project", "inventory", "baseline", "candidate", "binding", "authorizationRef")) return;
    const { plan, project, inventory, baseline, candidate, authorizationRef } = input;
    const expected = prepareMockBinding(plan);
    if (!expected || !validProject(plan, expected, project) || !isDigest(authorizationRef) ||
        !fields(baseline, "files", "manifest") || !fields(candidate, "files", "manifest")) return;

    const before = validateSourceManifest(inventory, baseline.files, baseline.manifest);
    const after = validateSourceManifest(inventory, candidate.files, candidate.manifest);
    const filePath = plan.original.filePath;
    if (before.digest !== plan.target.baselineDigest || after.digest !== plan.target.candidateDigest ||
        before.files.find(file => file.path === filePath)?.digest !== plan.baselineHash ||
        after.files.find(file => file.path === filePath)?.digest !== plan.candidateHash) return;
    const { repository, baseCommit, workflowRunId, taskId, retryCount, patchRef, policyDigest } = expected.binding;
    const source = validateSourceBinding({ repository, baseCommit, workflowRunId, taskId, retryCount, patchRef,
      policyDigest, filePath }, inventory, baseline.files, candidate.files, input.binding);
    const destination = structuredClone(plan.destination);
    Object.freeze(destination.context);
    const request = { kind: "mock-sonar-request/v1", source, bindingDigest: expected.digest,
      destination: Object.freeze(destination), authorizationRef, windowStart: plan.windowStart, deadline: plan.asOf } as const;
    return Object.freeze({ ...request, digest: canonicalDigest(request) });
  } catch {
    // Shared validation failures and private inputs never cross the acquisition boundary.
    return undefined;
  }
}
