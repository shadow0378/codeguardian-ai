import assert from "node:assert/strict";
import { test } from "node:test";
import { readSonarAnalysis, validateSonarConfiguration, type SonarOptions } from "./client.js";
import { mapFinding, ScanError } from "./findings.js";
import { analysis, branch, branches, bug, history, offline, organization, page, project, run, smell } from "./fixtures/analysis.js";

function read(options: SonarOptions) {
  return readSonarAnalysis(run.baseCommit, options);
}

test("GET requests stay on the EU host and share the exact branch and project across pages", async () => {
  const source = offline(branches, history, page([smell, bug], 1, 3, 2), page([smell], 2, 3, 2), branches, history);
  const result = await read(source);
  assert.equal(result.findings.length, 2);
  assert.equal(result.revision, run.baseCommit);
  assert.equal(result.analyzedAt, run.startedAt);
  const pages = source.calls.filter(call => call.url.pathname === "/api/issues/search");
  assert.deepEqual(pages.map(call => call.url.searchParams.get("p")), ["1", "2"]);
  for (const call of source.calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.redirect, "manual");
    assert.equal(call.authorized, true);
    assert.equal(call.url.origin, "https://sonarcloud.io");
    assert.ok(!call.url.href.includes(source.transport.env.SONAR_TOKEN!));
    const query = call.url.searchParams;
    if (call.url.pathname !== "/api/project_branches/list") assert.equal(query.get("branch"), branch);
    if (call.url.pathname === "/api/issues/search") {
      assert.equal(query.get("organization"), organization);
      assert.equal(query.get("componentKeys"), project);
      assert.equal(query.get("resolved"), "false");
      assert.equal(query.get("impactSoftwareQualities"), "MAINTAINABILITY,RELIABILITY");
    } else {
      assert.equal(query.get("project"), project);
    }
  }
});

test("mapping retains source identity, severity and dates and normalizes locations without changing messages", () => {
  const first = mapFinding(smell, project, organization);
  assert.equal(first.key, smell.key);
  assert.equal(first.severity, "MAJOR");
  assert.equal(first.updateDate, "2026-01-04T09:00:00.000Z");
  assert.equal(first.creationDate, "2026-01-03T09:45:00.000Z");
  assert.equal(first.issue.detectedAt, first.creationDate);
  assert.equal(first.issue.filePath, "src/main.ts");
  assert.equal(first.issue.line, 7);
  assert.equal(first.issue.description, smell.message);
  assert.match(first.issue.issueId, /^[a-f\d]{8}-[a-f\d]{4}-8[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
  assert.equal(first.issue.issueId, mapFinding(smell, project, organization).issue.issueId);
  const second = mapFinding(bug, project, organization);
  assert.equal(second.issue.issueId, bug.key);
  assert.equal(second.issue.detectedAt, second.updateDate);
  assert.equal(second.issue.line, 42);
  assert.equal(second.issue.severity, "high");
  for (const [severity, expected] of Object.entries({ INFO: "low", MINOR: "low", MAJOR: "medium", CRITICAL: "high", BLOCKER: "critical" })) {
    assert.equal(mapFinding({ ...smell, severity }, project, organization).issue.severity, expected);
  }
});

test("source rule and issue key stay distinct without changing the shared RepositoryIssue", () => {
  const original = mapFinding(smell, project, organization);
  const withRule = mapFinding({ ...smell, rule: "typescript:S7773" }, project, organization);
  assert.equal(original.rule, undefined);
  assert.equal(withRule.rule, "typescript:S7773");
  assert.equal(withRule.key, smell.key);
  assert.deepEqual(withRule.issue, original.issue);
  assert.equal(mapFinding({ ...smell, rule: null }, project, organization).rule, undefined);
  for (const rule of ["", "  ", 42, { key: "typescript:S1116" }]) {
    assert.throws(() => mapFinding({ ...smell, rule }, project, organization), { code: "INVALID_RESPONSE" });
  }
});

test("two pages cannot silently disagree about the source rule for one issue", async () => {
  const first = page([{ ...smell, rule: "typescript:S1116" }], 1, 2, 1);
  for (const rule of ["typescript:S7773", undefined]) {
    const second = page([{ ...smell, rule }], 2, 2, 1);
    await assert.rejects(read(offline(branches, history, first, second)), { code: "INVALID_RESPONSE" });
  }
});

test("does not fall back to main and discards results if a new analysis arrived mid-scan", async () => {
  const other = offline({ branches: [{ name: "main", type: "LONG" }] });
  await assert.rejects(read(other), { code: "BRANCH_NOT_FOUND" });
  assert.equal(other.calls.length, 1);
  const lagging = { analyses: [{ ...analysis, date: smell.creationDate }] };
  await assert.rejects(read(offline(branches, lagging)), { code: "ANALYSIS_CHANGED" });
  const changed = { analyses: [{ ...analysis, key: "analysis-2" }] };
  await assert.rejects(read(offline(branches, history, page([bug]), branches, changed)), { code: "ANALYSIS_CHANGED" });
});

test("offline validation accepts trimmed placeholders and returns no credentials", () => {
  const env = {
    SONAR_TOKEN: "  offline-placeholder\t", SONAR_PROJECT_KEY: " Team_1.app:demo-2 ", SONAR_ORGANIZATION: " Team_1.demo-2 "
  };
  assert.equal(validateSonarConfiguration(env), undefined);
});

test("offline validation and the client reject the same missing and malformed fields before HTTP", async () => {
  for (const [key, invalid] of [
    ["SONAR_TOKEN", "internal space"], ["SONAR_PROJECT_KEY", "project,other"], ["SONAR_ORGANIZATION", "org:other"]
  ]) {
    for (const value of [undefined, "", " \t ", invalid]) {
      const source = offline();
      if (value === undefined) delete source.transport.env[key];
      else source.transport.env[key] = value;
      const expected = { code: "CONFIGURATION", retryable: false, message: new RegExp(key) };
      assert.throws(() => validateSonarConfiguration(source.transport.env), expected);
      await assert.rejects(read(source), expected);
      assert.equal(source.calls.length, 0);
    }
  }
});

test("configuration errors name all invalid fields without copying values or headers", () => {
  const env = {
    SONAR_TOKEN: "Authorization: Bearer private-marker", SONAR_PROJECT_KEY: "private-project/other",
    SONAR_ORGANIZATION: "private-org,other"
  };
  assert.throws(() => validateSonarConfiguration(env), error => {
    assert.ok(error instanceof ScanError);
    for (const key of Object.keys(env)) assert.ok(error.message.includes(key));
    assert.doesNotMatch(JSON.stringify(error), /private-|authorization|bearer/i);
    return true;
  });
});

test("an invalid commit fails before configuration validation or HTTP", async () => {
  const source = offline();
  source.transport.env.SONAR_PROJECT_KEY = "project,other";
  await assert.rejects(readSonarAnalysis("short", source), { code: "INVALID_INPUT" });
  assert.equal(source.calls.length, 0);
});

test("authentication failures and redirects are never retried or echoed", async () => {
  for (const [status, code] of [[401, "UNAUTHORIZED"], [403, "FORBIDDEN"], [302, "HTTP_ERROR"]] as const) {
    const source = offline(new Response("sensitive upstream data", { status }));
    await assert.rejects(read(source), { code, retryable: false });
    assert.equal(source.calls.length, 1);
  }
  const source = offline();
  source.transport.fetch = async () => Response.json({ branches: [], echo: source.transport.env.SONAR_TOKEN });
  await assert.rejects(read(source), { code: "INVALID_RESPONSE" });
});

test("retries are bounded even when the service stays unavailable", async () => {
  const failures = Array.from({ length: 3 }, () => new Response(null, { status: 503, headers: { "Retry-After": "0" } }));
  const source = offline(...failures);
  await assert.rejects(read(source), { code: "UNAVAILABLE", retryable: true });
  assert.equal(source.calls.length, 3);
  const limited = offline(new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
  await assert.rejects(read(limited), { code: "RATE_LIMITED", retryable: true });
  assert.equal(limited.calls.length, 1);
});

test("network and timeout errors are sanitized and limited to three attempts", async () => {
  const failed = offline(...Array.from({ length: 3 }, () => new TypeError("upstream details")));
  await assert.rejects(read(failed), { code: "NETWORK", message: "Could not reach SonarQube Cloud." });
  assert.equal(failed.calls.length, 3);
  const stalled = offline();
  let attempts = 0;
  stalled.transport.timeoutMs = 5;
  stalled.transport.fetch = async (_url, init) => new Promise<Response>((_resolve, reject) => {
    attempts++;
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  await assert.rejects(read(stalled), { code: "TIMEOUT", retryable: true });
  assert.equal(attempts, 3);
});

test("malformed JSON, partial pagination and changing totals cannot masquerade as a complete scan", async () => {
  for (const invalid of [new Response("not json"), null, {}, page([], 2), page([], 1, 1), page([], 1, 0, 0)]) {
    const source = offline(branches, history, invalid);
    await assert.rejects(read(source), { code: "INVALID_RESPONSE", retryable: false });
    assert.equal(source.calls.length, 3);
  }
  const inconsistent = offline(branches, history, page([smell], 1, 2, 1), page([bug], 2, 3, 1));
  await assert.rejects(read(inconsistent), { code: "INVALID_RESPONSE" });
  await assert.rejects(read(offline(branches, history, page([], 1, 10001))), { code: "RESULT_LIMIT" });
});

test("rejects malformed, out-of-scope and unsafe finding fields instead of silently dropping them", () => {
  for (const invalid of [
    { severity: "UNKNOWN" }, { severity: undefined, impacts: [] }, { key: "" }, { message: 42 },
    { creationDate: "invalid" }, { creationDate: "2026-02-30T00:00:00Z" },
    { creationDate: null, updateDate: null }, { line: 0 }, { line: 1.5 },
    { component: `${project}:../outside.ts` }, { component: `${project}:C:\\outside.ts` },
    { component: "other:src/main.ts" }, { project: "other" }, { organization: "other" }
  ]) {
    assert.throws(() => mapFinding({ ...smell, ...invalid }, project, organization), { code: "INVALID_RESPONSE" });
  }
});
