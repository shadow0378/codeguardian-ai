import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export type Mode = "digest" | "test";
export const defaultRoot = resolve(import.meta.dirname, "../../../.omega/email");
const active = new Set<string>();
const states = ["in_progress", "accepted", "partial", "failed", "uncertain"] as const;
export type StoredStatus = typeof states[number];
export interface DeliveryRecord {
  status: StoredStatus;
  attempts: number;
  updatedAt?: string;
  code?: string;
}

function pathFor(root: string, mode: Mode, runId: string) {
  const key = createHash("sha256").update(runId).digest("hex");
  return resolve(root, `${mode}-${key}.json`);
}

// A claim is never removed or expired: SMTP and the local filesystem cannot
// commit atomically. Incomplete records must block another submission too.
export async function claim(root: string, mode: Mode, runId: string) {
  const path = pathFor(root, mode, runId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, JSON.stringify({ status: "in_progress", attempts: 0, updatedAt: new Date().toISOString() }),
      { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  active.add(path);
  return {
    async save(record: DeliveryRecord) {
      const temp = `${path}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify({ ...record, updatedAt: new Date().toISOString() }),
        { flag: "wx", mode: 0o600, flush: true });
      await rename(temp, path);
    },
    finish() { active.delete(path); }
  };
}

async function readRecord(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    // A missing claim is distinct from a record that cannot be decoded.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "";
  }
}

export async function readDeliveryStatus(runId: string, mode: Mode = "digest", root = defaultRoot, read = readRecord):
Promise<DeliveryRecord | { status: "not_found"; attempts: 0 }> {
  const path = pathFor(root, mode, runId);
  // A constrained reader may reject unsafe storage. Do not mask that as an absent claim.
  const raw = await read(path);
  if (raw === undefined) return { status: "not_found", attempts: 0 };
  const unknown = { status: "uncertain", attempts: 0, code: "RECORD_UNREADABLE" } as const;
  try {
    const { status, attempts, updatedAt, code } = JSON.parse(raw);
    if (!states.includes(status) || !Number.isInteger(attempts) || attempts < 0 || attempts > 3 ||
        typeof updatedAt !== "string" || new Date(updatedAt).toISOString() !== updatedAt) return unknown;
    if (status === "in_progress" && !active.has(path)) {
      return { status: "uncertain", attempts, updatedAt, code: "UNCONFIRMED_CLAIM" };
    }
    return { status, attempts, updatedAt, ...(typeof code === "string" && /^[A-Z_]{1,48}$/.test(code) && { code }) };
  } catch {
    return unknown;
  }
}
