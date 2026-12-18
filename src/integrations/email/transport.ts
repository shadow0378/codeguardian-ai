import { createTransport } from "nodemailer";
import type { EmailDraft } from "../../agents/morning-report/index.js";
import { readConfig, type EmailConfig, type Environment } from "./config.js";

export interface MailTransport {
  verify(): Promise<true>;
  send(draft: EmailDraft): Promise<{ accepted: string[]; rejected: string[] }>;
  close(): void;
}

export function createSmtpClient({ host, port, secure, auth }: EmailConfig) {
  const options = {
    host, port, auth, forceAuth: true,
    tls: { minVersion: "TLSv1.2" as const, rejectUnauthorized: true, servername: host },
    dnsTimeout: 10_000, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
    logger: false as const, debug: false, disableFileAccess: true, disableUrlAccess: true
  };
  if (port === 465 && secure === true) {
    return createTransport({ ...options, secure: true, requireTLS: false });
  }
  if (port === 587 && secure === false) {
    // Start with SMTP, but never authenticate or submit mail without a successful TLS upgrade.
    return createTransport({ ...options, secure: false, requireTLS: true, opportunisticTLS: false });
  }
  throw new TypeError("Invalid SMTP port and TLS mode.");
}

export function smtpTransport(config: EmailConfig): MailTransport {
  const client = createSmtpClient(config);
  return {
    verify: () => client.verify(),
    send: ({ subject, html, text }) => client.sendMail({
      from: config.from, bcc: config.recipients, subject, html, text, signal: AbortSignal.timeout(60_000)
    }),
    close: () => client.close()
  };
}

// Nodemailer also uses command=CONN for a socket lost *after* DATA. Only retry
// proven setup failures or an explicit negative response to this submission.
export function classify(error: unknown) {
  const { code, responseCode, command, timeoutType } = (error ?? {}) as {
    code?: string; responseCode?: number; command?: string; timeoutType?: string;
  };
  if (code === "EAUTH" || responseCode === 535) return { kind: "failed", code: "AUTH_FAILED" } as const;
  if (code === "ETLS") return { kind: "failed", code: "TLS_FAILED" } as const;
  if (code === "ETIMEDOUT" && ["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"].includes(timeoutType ?? "")) {
    return { kind: "retry", code: "SETUP_TIMEOUT" } as const;
  }
  if (code === "EDNS" || code === "ECONNREFUSED" || code === "EAI_AGAIN") {
    return { kind: "retry", code: "CONNECTION_FAILED" } as const;
  }
  if (["MAIL FROM", "RCPT TO", "DATA"].includes(command ?? "") && responseCode && responseCode >= 400 && responseCode < 600) {
    return responseCode < 500 ? { kind: "retry", code: "TEMPORARY_REJECTION" } as const
      : { kind: "failed", code: "REJECTED" } as const;
  }
  return { kind: "uncertain", code: "ACCEPTANCE_UNKNOWN" } as const;
}

export async function verifySmtp(env: Environment, connect = smtpTransport) {
  const config = readConfig(env);
  if (typeof config === "string") return { status: "invalid", code: config };
  let transport: MailTransport | undefined;
  try {
    transport = connect(config);
    await transport.verify();
    return { status: "verified" };
  } catch (error) {
    const failure = classify(error);
    return { status: "failed", code: failure.kind === "uncertain" ? "VERIFICATION_FAILED" : failure.code };
  } finally {
    transport?.close();
  }
}
