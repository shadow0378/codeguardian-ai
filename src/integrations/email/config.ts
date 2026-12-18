export type Environment = Readonly<Record<string, string | undefined>>;

export type ConfigError = "INVALID_ENABLED" | "INVALID_SMTP" | "MISSING_CREDENTIALS" | "INVALID_FROM" | "INVALID_RECIPIENTS";

export interface EmailConfig {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
  from: string;
  recipients: string[];
}

function hostname(value: string): boolean {
  const labels = value.split(".");
  return value.length <= 253 && labels.length >= 2 && /^[a-z]{2,63}$/i.test(labels.at(-1)!) &&
    labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

// Accept only bare ASCII mailboxes. Never pass display names, groups or unparsed headers to SMTP.
function mailbox(value: string): boolean {
  const [local, domain, extra] = value.split("@");
  return value.length <= 254 && extra === undefined && !!domain && hostname(domain) &&
    local.length <= 64 && local.split(".").every(part => /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/i.test(part));
}

export function readConfig(env: Environment): EmailConfig | ConfigError {
  const { SMTP_HOST: host, SMTP_PORT: port, SMTP_SECURE: secure, SMTP_USER: user, SMTP_PASSWORD: pass } = env;
  if (!host || !hostname(host) || !((port === "465" && secure === "true") || (port === "587" && secure === "false"))) {
    return "INVALID_SMTP";
  }
  if (!user?.trim() || !pass?.trim() || /[\p{Cc}]/u.test(user + pass)) return "MISSING_CREDENTIALS";
  const from = env.EMAIL_FROM ?? "";
  if (!mailbox(from)) return "INVALID_FROM";
  const to = env.EMAIL_TO ?? "";
  if (/[\p{Cc}\u2028\u2029]/u.test(to)) return "INVALID_RECIPIENTS";
  const addresses = to.split(",").map(address => address.trim());
  if (!addresses.every(mailbox)) return "INVALID_RECIPIENTS";
  const recipients = [...new Map(addresses.map(address => [address.toLowerCase(), address])).values()];
  return { host, port: Number(port), secure: secure === "true", auth: { user, pass }, from, recipients };
}
