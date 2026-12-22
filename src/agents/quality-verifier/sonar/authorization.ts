import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { bounded } from "../../../workflow/limits.js";
import { backendSources } from "../project/backend-inventory.js";
import type { BaselineRequest } from "./baseline.js";
import { fields } from "./binding.js";
import type { BaselineClaimStore } from "./claims.js";

const permissions = ["acquire-source", "disclose-source", "execute-scanner", "read-evidence"] as const;
type Permission = typeof permissions[number];

// These are authenticated expectations returned by a trusted host, not an approval format for callers.
function expected(request: BaselineRequest, permission: Permission, challenge: string) {
  const { repository, baseCommit, operationId, requestDigest, manifestDigest, notBefore, expiresAt, destination } = request;
  const { organization, project, context, scannerDigest, configurationDigest, scopeDigest } = destination;
  return { kind: "offline-baseline-permission/v1", purpose: request.scope, permission, challenge,
    repository, baseCommit, operationId, requestDigest, manifestDigest, notBefore, expiresAt,
    organization, project, branch: context.id, scannerDigest, configurationDigest, scopeDigest,
    ...(permission === "disclose-source" ? { paths: backendSources } : {}) } as const;
}

export type BaselinePermission = ReturnType<typeof expected>;
export interface BaselineAuthority {
  readonly store: BaselineClaimStore;
  // Authenticate each decision independently, from host-held policy. Never echo an untrusted request.
  verify(permission: Permission, challenge: string, signal: AbortSignal): Promise<BaselinePermission | undefined>;
}

/** No provider, transport or scanner is reached unless all four decisions cover this exact operation. */
export async function authorizeBaseline(authority: BaselineAuthority, request: BaselineRequest, signal: AbortSignal) {
  for (const permission of permissions) {
    const challenge = randomUUID();
    const decision = await bounded(signal, () => authority.verify(permission, challenge, signal));
    const required = expected(request, permission, challenge);
    if (!decision || !fields(decision, ...Object.keys(required)) || !isDeepStrictEqual(decision, required)) return false;
  }
  return true;
}
