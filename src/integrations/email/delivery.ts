import { setTimeout as delay } from "node:timers/promises";
import { display } from "../../agents/morning-report/evidence.js";
import { readConfig, type Environment } from "./config.js";
import { composeDigest, type DigestInput } from "./digest.js";
import { claim, defaultRoot, readDeliveryStatus, type DeliveryRecord, type Mode, type StoredStatus } from "./records.js";
import { classify, smtpTransport } from "./transport.js";

export interface DeliveryInput extends DigestInput {
  readonly authorized: boolean;
}

export interface DeliveryResult {
  readonly workflowRunId: string;
  readonly status: StoredStatus | "disabled" | "not_authorized" | "invalid" | "duplicate";
  readonly attempts: number;
  readonly code?: string;
}

export interface Dependencies {
  env?: Environment;
  root?: string;
  connect?: typeof smtpTransport;
  wait?: (ms: number) => Promise<void>;
}

export function createDelivery({ env = process.env, root = defaultRoot, connect = smtpTransport, wait = delay }: Dependencies = {},
  mode: Mode = "digest") {
  return async function deliver(input: DeliveryInput): Promise<DeliveryResult> {
    const workflowRunId = input.channels?.dashboard?.report?.run?.workflowRunId;
    if (typeof workflowRunId !== "string" || !workflowRunId.trim() || display(workflowRunId) !== workflowRunId) {
      return { workflowRunId: "", status: "invalid", attempts: 0, code: "INVALID_RUN" };
    }
    const initial = { workflowRunId, attempts: 0 };
    if (!env.EMAIL_ENABLED || env.EMAIL_ENABLED === "false") return { ...initial, status: "disabled" };
    if (env.EMAIL_ENABLED !== "true") return { ...initial, status: "invalid", code: "INVALID_ENABLED" };
    if (input.authorized !== true) return { ...initial, status: "not_authorized" };
    const config = readConfig(env);
    if (typeof config === "string") return { ...initial, status: "invalid", code: config };
    if (mode === "test" && config.recipients.length !== 1) return { ...initial, status: "invalid", code: "ONE_TEST_RECIPIENT_REQUIRED" };
    let draft;
    try {
      draft = composeDigest(input, env.DASHBOARD_URL);
      if (mode === "test") draft = { ...draft, subject: `[TEST · Offline fixture] ${draft.subject}` };
    } catch {
      return { ...initial, status: "invalid", code: "INVALID_REPORT" };
    }

    let owner;
    try {
      owner = await claim(root, mode, workflowRunId);
    } catch {
      return { ...initial, status: "failed", code: "STORAGE_UNAVAILABLE" };
    }
    if (!owner) {
      const prior = await readDeliveryStatus(workflowRunId, mode, root);
      if (prior.status === "not_found") return { ...initial, status: "uncertain", code: "MISSING_CLAIM" };
      return { workflowRunId, attempts: prior.attempts, code: prior.code,
        status: prior.status === "accepted" ? "duplicate" : prior.status };
    }

    let attempts = 0;
    let transport;
    let outcome: DeliveryRecord;
    try {
      transport = connect(config);
      const limit = mode === "test" ? 1 : 3;
      while (true) {
        await owner.save({ status: "in_progress", attempts: attempts + 1 });
        attempts++;
        try {
          const { accepted, rejected } = await transport.send(draft);
          if (!accepted.length) outcome = { status: "uncertain", attempts, code: "ACCEPTANCE_UNKNOWN" };
          else if (rejected.length || !config.recipients.every(address => accepted.includes(address))) {
            outcome = { status: "partial", attempts, code: "CHECK_RECIPIENTS" };
          } else outcome = { status: "accepted", attempts };
        } catch (error) {
          const failure = classify(error);
          if (failure.kind === "retry" && attempts < limit) {
            await wait(500 * 2 ** (attempts - 1));
            continue;
          }
          outcome = { status: failure.kind === "uncertain" ? "uncertain" : "failed", attempts, code: failure.code };
        }
        await owner.save(outcome);
        return { workflowRunId, ...outcome };
      }
    } catch {
      // Never translate a failed final write into a safe-to-retry SMTP failure.
      return { workflowRunId, attempts, status: attempts ? "uncertain" : "failed", code: "DELIVERY_INTERRUPTED" };
    } finally {
      owner.finish();
      try { transport?.close(); } catch { /* Closing cannot reverse acceptance. */ }
    }
  };
}

/** Call only after report generation and the orchestrator's external action approval. */
export const deliverMorningReport = createDelivery();
