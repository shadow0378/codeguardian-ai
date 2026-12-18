import { createHash, type UUID } from "node:crypto";
import type { ExecutionError, IssueSeverity, RepositoryIssue } from "../../types.js";

/** Only fixed, safe messages cross the HTTP boundary. Never attach response bodies or causes. */
export class ScanError extends Error implements ExecutionError {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
  }

  toJSON(): ExecutionError {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}

export function expectResponse(condition: unknown): asserts condition {
  if (!condition) throw new ScanError("INVALID_RESPONSE", "SonarQube returned invalid or incomplete data.");
}

export function record(value: unknown): Record<string, unknown> {
  expectResponse(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  expectResponse(typeof value === "string" && value.trim().length > 0);
  return value;
}

export function timestamp(value: unknown): string {
  const source = text(value);
  expectResponse(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(source));
  const parsed = Date.parse(source);
  // Date.parse normalizes impossible days (for example February 30) into the next month.
  const day = source.slice(0, 10);
  expectResponse(Number.isFinite(parsed) && new Date(day).toISOString().startsWith(day));
  return new Date(parsed).toISOString();
}

/** The source key and original severity stay available even when the shared format is narrower. */
export interface SonarFinding {
  readonly key: string;
  /** Rule repository and ID, distinct from the unique issue key. Not all findings have a rule. */
  readonly rule?: string;
  readonly severity: string;
  readonly creationDate?: string;
  readonly updateDate?: string;
  readonly issue: RepositoryIssue;
}

function issueId(project: string, key: string): UUID {
  if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key)) return key as UUID;

  // UUIDv8: hash a project-scoped key and set the version and RFC variant bits.
  const bytes = createHash("sha256").update(`sonarcloud.io\0${project}\0${key}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const levels: Record<string, IssueSeverity> = {
  INFO: "low", MINOR: "low", LOW: "low", MAJOR: "medium", MEDIUM: "medium",
  CRITICAL: "high", HIGH: "high", BLOCKER: "critical"
};

function sourceSeverity(raw: Record<string, unknown>): string {
  if (raw.severity != null) {
    const severity = text(raw.severity);
    expectResponse(Object.hasOwn(levels, severity));
    return severity;
  }
  // Newer responses can have only per-quality impacts. Select the strongest relevant one.
  expectResponse(Array.isArray(raw.impacts));
  const order = ["INFO", "LOW", "MEDIUM", "HIGH", "BLOCKER"];
  let highest = -1;
  for (const item of raw.impacts) {
    const impact = record(item);
    if (impact.softwareQuality !== "MAINTAINABILITY" && impact.softwareQuality !== "RELIABILITY") continue;
    const rank = order.indexOf(text(impact.severity));
    expectResponse(rank >= 0);
    highest = Math.max(highest, rank);
  }
  expectResponse(highest >= 0);
  return order[highest];
}

function relativePath(component: string, project: string): string {
  if (component === project) return "."; // A project-level finding has no file.
  expectResponse(component.startsWith(`${project}:`));
  const path = component.slice(project.length + 1).replaceAll("\\", "/");
  expectResponse(!/[:\x00-\x1f]/.test(path));
  expectResponse(path.split("/").every(part => part && part !== "." && part !== ".."));
  return path;
}

export function mapFinding(value: unknown, project: string, organization: string): SonarFinding {
  const raw = record(value);
  expectResponse(raw.project === undefined || raw.project === project);
  expectResponse(raw.organization === undefined || raw.organization === organization);
  const key = text(raw.key);
  const severity = sourceSeverity(raw);
  const filePath = relativePath(text(raw.component), project);
  const line = raw.line ?? (raw.textRange == null ? undefined : record(raw.textRange).startLine);
  expectResponse(line === undefined || (typeof line === "number" && Number.isSafeInteger(line) && line > 0));
  const creationDate = raw.creationDate == null ? undefined : timestamp(raw.creationDate);
  const updateDate = raw.updateDate == null ? undefined : timestamp(raw.updateDate);
  const detectedAt = creationDate ?? updateDate;
  expectResponse(detectedAt);
  return {
    key, severity, creationDate, updateDate,
    ...(raw.rule == null ? {} : { rule: text(raw.rule) }),
    issue: {
      issueId: issueId(project, key),
      description: text(raw.message),
      severity: levels[severity],
      filePath,
      ...(line === undefined ? {} : { line }),
      detectedAt
    }
  };
}
