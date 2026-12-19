import { readDeliveryStatus } from "../../integrations/email/records.js";
import type { DigestRecord } from "../contracts.js";
import { requireData, storage } from "../errors.js";
import { readPublication } from "./files.js";

export function readDigest(root: string, id: string): Promise<DigestRecord> {
  return storage(async () => {
    const record = await readDeliveryStatus(id, "digest", root, path => readPublication(root, path, 16_384));
    if (record.status === "not_found") return { status: "not_found", attempts: null, updatedAt: null };
    const { attempts, updatedAt, status } = record;
    if (!updatedAt) return { status: "uncertain", attempts: null, updatedAt: null };
    requireData(attempts === 0 || attempts === 1 || attempts === 2 || attempts === 3);
    return { status, attempts, updatedAt };
  });
}
