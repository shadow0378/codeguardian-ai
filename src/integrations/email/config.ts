export type Environment = Readonly<Record<string, string | undefined>>;

export type ConfigError = "INVALID_ENABLED" | "INVALID_SMTP" | "MISSING_CREDENTIALS" | "INVALID_FROM" | "INVALID_RECIPIENTS";

const required = ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASSWORD", "EMAIL_FROM", "EMAIL_TO"];
const guidance: Record<ConfigError, string> = {
  INVALID_ENABLED: "Set EMAIL_ENABLED to true or false, or leave it unset to disable delivery.",
  INVALID_SMTP: "Use a DNS hostname for SMTP_HOST and pair SMTP_PORT/SMTP_SECURE as 465/true or 587/false.",
  MISSING_CREDENTIALS: "Set nonblank SMTP_USER and SMTP_PASSWORD without control characters.",
  INVALID_FROM: "Set EMAIL_FROM to one bare ASCII mailbox without a display name.",
  INVALID_RECIPIENTS: "Set EMAIL_TO to comma-separated bare ASCII mailboxes without empty entries or control characters."
};

/** Offline operator preflight. Never return the parsed config or any supplied values. */
export function validateConfig(env: Environment) {
  const enabled = env.EMAIL_ENABLED;
  const missing = required.filter(name => !env[name]?.trim());
  if (missing.length) {
    return { status: "invalid", code: "MISSING_CONFIGURATION", message: `Set these required fields: ${missing.join(", ")}.` };
  }
  const config = enabled && enabled !== "true" && enabled !== "false" ? "INVALID_ENABLED" : readConfig(env);
  if (typeof config === "string") return { status: "invalid", code: config, message: guidance[config] };
  return { status: "valid", deliveryEnabled: enabled === "true", recipientCount: config.recipients.length };
}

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
