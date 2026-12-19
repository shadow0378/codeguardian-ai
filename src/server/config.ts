import { resolve } from "node:path";
import { defaultRoot } from "../integrations/email/records.js";

export interface ReportingConfig {
  host: "127.0.0.1" | "::1";
  port: number;
  runsRoot: string;
  emailRoot: string;
}

export function reportingConfig(env: NodeJS.ProcessEnv = process.env): ReportingConfig {
  const host = env.REPORTING_HOST ?? "127.0.0.1";
  const port = env.REPORTING_PORT ?? "3001";
  if ((host !== "127.0.0.1" && host !== "::1") || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 ||
      env.REPORTING_RUNS_ROOT === "" || env.REPORTING_EMAIL_ROOT === "") {
    throw new Error("Invalid reporting configuration.");
  }
  return { host, port: Number(port), runsRoot: resolve(env.REPORTING_RUNS_ROOT ?? "runs"),
    emailRoot: resolve(env.REPORTING_EMAIL_ROOT ?? defaultRoot) };
}
