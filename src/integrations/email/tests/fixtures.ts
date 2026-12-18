import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { EmailDraft } from "../../../agents/morning-report/index.js";
import { channels, checkpoint } from "../../../agents/morning-report/tests/fixtures.js";
import type { MailTransport } from "../transport.js";

export function environment(): Record<string, string | undefined> {
  return { SMTP_HOST: "smtp.test.invalid", SMTP_PORT: "587", SMTP_SECURE: "false", SMTP_USER: randomUUID(),
    SMTP_PASSWORD: randomUUID(), EMAIL_FROM: "from@test.invalid", EMAIL_TO: "one@test.invalid", EMAIL_ENABLED: "true" };
}

export async function report(input = checkpoint()) {
  return { checkpoint: input, channels: await channels(input), authorized: true };
}

export async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cg-email-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = environment();
  const sent: EmailDraft[] = [];
  const delays: number[] = [];
  const counts = { connect: 0, verify: 0, close: 0 };
  const transport: MailTransport = {
    async send(draft) { sent.push(draft); return { accepted: [env.EMAIL_TO!], rejected: [] }; },
    async verify() { counts.verify++; return true; },
    close() { counts.close++; }
  };
  const dependencies = { root, env, connect() { counts.connect++; return transport; }, async wait(ms: number) { delays.push(ms); } };
  return { root, env, dependencies, sent, delays, counts, transport };
}
