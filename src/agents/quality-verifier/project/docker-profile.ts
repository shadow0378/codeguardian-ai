import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../../code-repair/workspace.js";
import { isDigest, type HostPolicy } from "./policy.js";

/** All three values come from the reviewed build, never an agent or a tag. */
export interface VerificationImage {
  readonly imageId: string;
  readonly dependencyDigest: string;
  readonly definitionsDigest: string;
}

export function validImage(image: VerificationImage) {
  if (!image) return false;
  const { imageId, dependencyDigest, definitionsDigest } = image;
  return isDeepStrictEqual(image, { imageId, dependencyDigest, definitionsDigest }) &&
    typeof imageId === "string" && /^sha256:[a-f0-9]{64}$/.test(imageId) &&
    isDigest(dependencyDigest) && isDigest(definitionsDigest);
}

// The entire source tree for this profile is one reviewed synthetic module. The
// test, compiler config, harness and manifests are independent read-only image inputs.
export const modulePath = "src/number.ts";
export const sourceHashes = Object.freeze({
  baseline: sha256("export const count = parseInt('42', 10);\n"),
  candidate: sha256("export const count = Number.parseInt('42', 10);\n")
});
export function treeDigest(hash: string, definitions: string) {
  return sha256(JSON.stringify([[modulePath, hash], ["trusted-definitions", definitions]]));
}

const profile = "synthetic-number-v1";
export function imageLabels(image: VerificationImage) {
  return { "codeguardian.profile": profile, "codeguardian.dependencies": image.dependencyDigest,
    "codeguardian.definitions": image.definitionsDigest };
}

// Return a fresh configuration for each container. No executable, argument,
// mount, endpoint, environment or resource override is part of the public API.
export function confinement() {
  const scratch = "rw,nosuid,nodev,noexec,size=64m,mode=0700,uid=10001,gid=10001";
  return {
    Entrypoint: ["/usr/local/bin/node", "/project/runner.mjs"], WorkingDir: "/project", User: "10001:10001",
    Env: ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "LANG=C.UTF-8", "TZ=UTC", "TMPDIR=/tmp"],
    NetworkDisabled: true, Tty: false, Healthcheck: { Test: ["NONE"] },
    HostConfig: {
      NetworkMode: "none", IpcMode: "none", Privileged: false, ReadonlyRootfs: true,
      CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"],
      Memory: 1024 ** 3, MemorySwap: 1024 ** 3, NanoCpus: 2_000_000_000, PidsLimit: 128,
      Tmpfs: { "/tmp": scratch, "/project/input": scratch },
      LogConfig: { Type: "json-file", Config: { "max-size": "256k", "max-file": "1" } }
    }
  };
}

export function dockerPolicy(image: VerificationImage): HostPolicy {
  if (!validImage(image)) throw new TypeError("Expected an immutable reviewed verification image.");
  const { imageId, dependencyDigest, definitionsDigest } = image;
  const environmentDigest = sha256(JSON.stringify([profile, "linux/amd64", imageId, confinement()]));
  return { dependencyDigest, definitionsDigest, environmentDigest, timeoutMs: 55_000,
    testIds: [sha256("src/number.test.ts:parses the reviewed decimal"), sha256("src/number.test.ts:system Git plumbing")] };
}

/** Pin this value in the independent Phase 7C review BEFORE repair. An
 * existing structural-only grant cannot silently opt in to running Docker. */
export function dockerSuiteHash(image: VerificationImage) {
  return sha256(JSON.stringify(["docker-project/v1", dockerPolicy(image), modulePath, sourceHashes]));
}
