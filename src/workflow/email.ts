import { isDeepStrictEqual } from "node:util";
import { readConfig } from "../integrations/email/config.js";
import { createDelivery, deliverMorningReport, type DeliveryResult } from "../integrations/email/delivery.js";
import type { DigestInput } from "../integrations/email/digest.js";
import type { Delivery, WorkflowEmail } from "./types.js";

const receipts = {
  accepted: "sent", duplicate: "sent", disabled: "disabled", not_authorized: "disabled",
  invalid: "failed", failed: "failed", partial: "uncertain", in_progress: "uncertain", uncertain: "uncertain"
} as const satisfies Record<DeliveryResult["status"], Delivery>;

/** Called outside the graph, only after the report and the sending receipt are durable. */
export async function dispatchDigest(email: WorkflowEmail, input: DigestInput & { branch: string },
                                     deliveryId: string, signal: AbortSignal): Promise<Delivery> {
  const { run } = input.checkpoint;
  const { dependencies, approve } = email;
  const env = dependencies?.env ?? process.env;
  if (!env.EMAIL_ENABLED || env.EMAIL_ENABLED === "false") return "disabled";
  if (env.EMAIL_ENABLED !== "true" || deliveryId !== `${run.workflowRunId}:morning` ||
      !isDeepStrictEqual(input.channels.dashboard.report.run, run)) return "failed";
  const config = readConfig(env);
  if (typeof config === "string") return "failed";
  signal.throwIfAborted();
  const approved = await approve({ run: structuredClone(run), branch: input.branch, deliveryId,
    recipients: [...config.recipients] }, signal);
  signal.throwIfAborted();
  // A decision for one recipient list cannot authorize a changed configuration.
  if (approved !== true || !isDeepStrictEqual(config, readConfig(env))) return "disabled";
  const send = dependencies ? createDelivery(dependencies) : deliverMorningReport;
  try {
    const result = await send({ ...input, authorized: true });
    return result.workflowRunId === run.workflowRunId ? receipts[result.status] : "uncertain";
  } catch {
    // Once handed to the transport, a thrown error is not proof that submission failed.
    return "uncertain";
  }
}
