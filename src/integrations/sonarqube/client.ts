import { setTimeout as delay } from "node:timers/promises";
import { expectResponse, mapFinding, record, ScanError, timestamp, type SonarFinding } from "./findings.js";

export interface SonarOptions {
  readonly branch: string;
  /** A custom transport must bring its own environment, never the live process token. */
  readonly transport?: { env: NodeJS.ProcessEnv; fetch: typeof fetch; timeoutMs?: number };
}

interface RequestOptions extends SonarOptions {
  readonly signal?: AbortSignal;
  readonly onRetry?: (error: ScanError, attempt: number) => void;
}

const maxAttempts = 3;
const pageSize = 100;
const maxResults = 10_000;

function httpError(status: number): ScanError {
  if (status === 401) return new ScanError("UNAUTHORIZED", "SonarQube rejected the supplied credentials.");
  if (status === 403) return new ScanError("FORBIDDEN", "SonarQube denied access to the project.");
  if (status === 429) return new ScanError("RATE_LIMITED", "SonarQube rate limit reached.", true);
  if (status === 408 || status >= 500) {
    return new ScanError("UNAVAILABLE", `SonarQube is unavailable (HTTP ${status}).`, true);
  }
  return new ScanError("HTTP_ERROR", `SonarQube request failed (HTTP ${status}).`);
}

function retryDelay(header: string | null, attempt: number): number {
  if (!header) return 200 * 2 ** (attempt - 1);
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 200 * 2 ** (attempt - 1);
}

function readConfiguration(env: NodeJS.ProcessEnv) {
  const token = env.SONAR_TOKEN?.trim() ?? "";
  const project = env.SONAR_PROJECT_KEY?.trim() ?? "";
  const organization = env.SONAR_ORGANIZATION?.trim() ?? "";
  const errors: string[] = [];
  if (!token) errors.push("SONAR_TOKEN is required.");
  else if (/\s/.test(token)) errors.push("SONAR_TOKEN must not contain whitespace.");
  if (!project) errors.push("SONAR_PROJECT_KEY is required.");
  else if (!/^[\w.:-]+$/.test(project)) errors.push("SONAR_PROJECT_KEY allows only A-Z, a-z, 0-9, _, ., : and -.");
  if (!organization) errors.push("SONAR_ORGANIZATION is required.");
  else if (!/^[\w.-]+$/.test(organization)) errors.push("SONAR_ORGANIZATION allows only A-Z, a-z, 0-9, _, . and -.");
  if (errors.length) throw new ScanError("CONFIGURATION", errors.join(" "));
  return { token, project, organization };
}

/** Validate local syntax only. Never return credentials to a configuration-check caller. */
export function validateSonarConfiguration(env: NodeJS.ProcessEnv): void {
  readConfiguration(env);
}

function connection(options: RequestOptions) {
  const { env, fetch: send, timeoutMs = 10_000 } = options.transport ?? { env: process.env, fetch };
  const { token, project, organization } = readConfiguration(env);

  async function get(path: string, params: Record<string, string>) {
    const url = new URL(path, "https://sonarcloud.io");
    url.search = new URLSearchParams(params).toString();
    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      let retryAfter: string | null = null;
      try {
        const response = await send(url, {
          method: "GET", redirect: "manual", signal,
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }
        });
        if (!response.ok) {
          retryAfter = response.headers.get("retry-after");
          await response.body?.cancel();
          throw httpError(response.status);
        }
        const body: unknown = await response.json();
        // Never propagate an echoed credential, even in an otherwise valid finding.
        expectResponse(!JSON.stringify(body).includes(token));
        return record(body);
      } catch (cause) {
        if (options.signal?.aborted) throw new ScanError("CANCELLED", "Repository scan cancelled.");
        const error = requestError(cause, controller.signal.aborted);
        const wait = retryDelay(retryAfter, attempt);
        // A long server cooldown is for the caller to reschedule, not to ignore or wait out here.
        if (!error.retryable || attempt >= maxAttempts || wait > 5_000) throw error;
        options.onRetry?.(error, attempt + 1);
        await delay(wait, undefined, { signal: options.signal });
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return { project, organization, get };
}

function requestError(cause: unknown, timedOut: boolean): ScanError {
  if (cause instanceof ScanError) return cause;
  if (timedOut) return new ScanError("TIMEOUT", "SonarQube request timed out.", true);
  if (cause instanceof SyntaxError) return new ScanError("INVALID_RESPONSE", "SonarQube returned invalid JSON.");
  return new ScanError("NETWORK", "Could not reach SonarQube Cloud.", true);
}

type Connection = ReturnType<typeof connection>;

async function snapshot({ get, project }: Connection, branch: string) {
  const { branches } = await get("/api/project_branches/list", { project });
  expectResponse(Array.isArray(branches));
  const entries = branches.map(record);
  expectResponse(entries.every(item => typeof item.name === "string" && item.name.length > 0));
  const entry = entries.find(item => item.name === branch);
  if (!entry) throw new ScanError("BRANCH_NOT_FOUND", "No SonarQube analysis branch matches the requested branch.");
  expectResponse(entry.type === "LONG" || entry.type === "SHORT");
  const branchDate = entry.analysisDate == null ? null : timestamp(entry.analysisDate);
  let analyzedAt = branchDate;
  let revision = entry.revision;
  let analysisKey: unknown;
  if (entry.type === "LONG") {
    // Cloud exposes project analysis history only for long-lived branches.
    const { analyses } = await get("/api/project_analyses/search", { project, branch, p: "1", ps: "1" });
    expectResponse(Array.isArray(analyses) && analyses.length <= 1);
    revision = null;
    if (analyses.length) {
      const latest = record(analyses[0]);
      analysisKey = latest.key;
      expectResponse(typeof analysisKey === "string" && analysisKey.length > 0);
      analyzedAt = timestamp(latest.date);
      if (branchDate && branchDate !== analyzedAt) {
        throw new ScanError("ANALYSIS_CHANGED", "Branch and analysis history disagree. Wait for SonarQube to finish updating.", true);
      }
      revision = latest.revision;
    }
  }
  if (revision == null || revision === "") return { revision: null, analyzedAt, analysisKey };
  expectResponse(typeof revision === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision));
  return { revision: revision.toLowerCase(), analyzedAt, analysisKey };
}

async function readPages({ get, project, organization }: Connection, branch: string) {
  const findings = new Map<string, SonarFinding>();
  let total: number | undefined;
  let size: number | undefined;
  for (let page = 1; ; page++) {
    const response = await get("/api/issues/search", {
      componentKeys: project, organization, branch, resolved: "false",
      impactSoftwareQualities: "MAINTAINABILITY,RELIABILITY",
      s: "FILE_LINE", p: String(page), ps: String(pageSize)
    });
    const paging = record(response.paging);
    expectResponse(paging.pageIndex === page && Array.isArray(response.issues));
    expectResponse(typeof paging.total === "number" && Number.isSafeInteger(paging.total) && paging.total >= 0);
    expectResponse(typeof paging.pageSize === "number" && Number.isSafeInteger(paging.pageSize) &&
      paging.pageSize > 0 && paging.pageSize <= pageSize);
    total ??= paging.total;
    size ??= paging.pageSize;
    if (total > maxResults) throw new ScanError("RESULT_LIMIT", "Too many SonarQube findings for a complete scan.");
    expectResponse(paging.total === total && paging.pageSize === size);
    expectResponse(response.issues.length === Math.min(size, total - (page - 1) * size));
    for (const item of response.issues) {
      const finding = mapFinding(item, project, organization);
      const previous = findings.get(finding.key);
      // Do not let page order choose which rule authorizes a repair.
      if (previous) expectResponse(previous.rule === finding.rule);
      else findings.set(finding.key, finding);
    }
    if (page * size >= total) return [...findings.values()];
  }
}

export async function readSonarAnalysis(baseCommit: string, options: RequestOptions) {
  if (typeof options.branch !== "string" || !options.branch.trim() || typeof baseCommit !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit)) {
    throw new ScanError("INVALID_INPUT", "Supply a branch name and a full Git commit SHA.");
  }
  const client = connection(options);
  const before = await snapshot(client, options.branch);
  if (before.revision && before.revision !== baseCommit.toLowerCase()) {
    throw new ScanError("STALE_ANALYSIS", `SonarQube analyzed ${before.revision}, not the requested ${baseCommit}.`);
  }
  const findings = await readPages(client, options.branch);
  const after = await snapshot(client, options.branch);
  if (before.revision !== after.revision || before.analyzedAt !== after.analyzedAt ||
      before.analysisKey !== after.analysisKey) {
    throw new ScanError("ANALYSIS_CHANGED", "SonarQube analysis changed during pagination. Discarded the scan.", true);
  }
  return { revision: before.revision, analyzedAt: before.analyzedAt, findings };
}
