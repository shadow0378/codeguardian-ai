import { isDeepStrictEqual } from "node:util";
import { isDigest } from "../project/policy.js";
import { prepareMockAcquisition, type MockAcquisitionInput } from "./acquisition.js";
import { canonicalDigest, fields } from "./binding.js";
import type { MockAnalysis, MockPlan } from "./evidence.js";

// In-memory template only. The root is an isolated, measured export, never the checkout.
const properties = Object.freeze({
  "sonar.host.url": "https://sonarcloud.io",
  "sonar.organization": "shadow0378",
  "sonar.projectKey": "shadow0378_codeguardian-ai-verification",
  "sonar.sources": ".",
  "sonar.sourceEncoding": "UTF-8"
} as const);
const main = Object.freeze({ kind: "branch", id: "main" } as const);
export const profile = Object.freeze({ kind: "offline-cloud-scanner/v1", subscription: "Free", method: "Manual, JS/TS & Web",
  automatic: false, context: main, scope: "overall", properties } as const);

/** Independently reviewed toolchain and effective settings (profile, rules, exclusions and gate). */
export interface ScannerPins {
  readonly scannerDigest: string;
  readonly settingsDigest: string;
}

/** Build the only allowed destination before preparing the C2B request and mock approval. */
export function verificationDestination(pins: ScannerPins, inventoryDigest: string): MockPlan["destination"] {
  if (!fields(pins, "scannerDigest", "settingsDigest") || !isDigest(pins.scannerDigest) ||
      !isDigest(pins.settingsDigest) || !isDigest(inventoryDigest)) throw new TypeError("Invalid scanner expectations.");
  return Object.freeze({ organization: properties["sonar.organization"], project: properties["sonar.projectKey"], context: main,
    scannerDigest: pins.scannerDigest, configurationDigest: canonicalDigest({ profile, settingsDigest: pins.settingsDigest }),
    scopeDigest: canonicalDigest({ kind: "reviewed-export/v1", inventoryDigest, scope: profile.scope }) });
}

/** Descriptors are not executable and carry no source, credentials, grants or workspace paths. */
export function prepareScannerPair(input: MockAcquisitionInput, pins: ScannerPins) {
  try {
    const request = prepareMockAcquisition(input);
    if (!request) return;
    const { original, candidateRevision, baselineHash, candidateHash } = input.plan;
    const { source, digest: requestDigest } = request;
    const destination = verificationDestination(pins, input.baseline.manifest.inventoryDigest);
    if (source.repository !== "shadow0378/codeguardian-ai" || original.organization !== destination.organization ||
        original.project !== "shadow0378_codeguardian-ai" || !isDeepStrictEqual(original.context, main) ||
        !isDeepStrictEqual(request.destination, destination)) return;

    function phaseInput(phase: MockAnalysis["phase"]) {
      const baseline = phase === "baseline";
      const descriptor = { kind: "offline-scanner-input/v1", phase, requestDigest, profile, destination,
        sourceBindingDigest: source.digest,
        manifestDigest: baseline ? source.baselineManifestDigest : source.candidateManifestDigest,
        fileHash: baseline ? baselineHash : candidateHash,
        revision: baseline ? source.baseCommit : candidateRevision } as const;
      return Object.freeze({ ...descriptor, digest: canonicalDigest(descriptor) });
    }
    return Object.freeze({ kind: "offline-scanner-pair/v1", verified: false, externalConfirmation: false,
      requestDigest, baseline: phaseInput("baseline"), candidate: phaseInput("candidate") } as const);
  } catch {
    return undefined;
  }
}

export type ScannerPair = NonNullable<ReturnType<typeof prepareScannerPair>>;
