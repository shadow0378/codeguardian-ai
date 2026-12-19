import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "../../workflow/tests/fixtures.js";
import { reportingConfig } from "../config.js";
import { errorResponse } from "../errors.js";
import { route } from "../routes.js";
import { api, publish, scanning } from "./fixtures.js";

test("loopback defaults and explicit port/root overrides; wildcard hosts and bad ports fail closed", () => {
  const defaults = reportingConfig({});
  assert.equal(defaults.host, "127.0.0.1");
  assert.equal(defaults.port, 3001);
  const config = reportingConfig({ REPORTING_HOST: "::1", REPORTING_PORT: "3002", REPORTING_RUNS_ROOT: "elsewhere" });
  assert.equal(config.port, 3002);
  assert.equal(config.host, "::1");
  assert.notEqual(config.runsRoot, defaults.runsRoot);
  for (const host of ["0.0.0.0", "::", "localhost.example", ""]) assert.throws(() => reportingConfig({ REPORTING_HOST: host }));
  for (const port of ["0", "080", "-1", "3001x", "65536"]) assert.throws(() => reportingConfig({ REPORTING_PORT: port }));
});

test("health checks only the clock; absent storage stays absent and missing runs are not errors in history", async t => {
  const { root } = await fixture(t);
  const { get, failure } = await api(t, join(root, "not-created"));
  const health = await get<"health">("/api/health");
  assert.deepEqual(health, { status: "ok", checkedAt: new Date(health.checkedAt).toISOString() });
  assert.deepEqual(await get("/api/runs"), { items: [], nextCursor: null });
  await failure("/api/runs/latest", 404, "NO_RUNS");
  await failure("/api/runs/unknown", 404, "RUN_NOT_FOUND");
  await failure("/api/runs/unknown/email-status", 404, "RUN_NOT_FOUND");
  await failure("/api/runs/", 400, "INVALID_RUN_ID");
  await failure("/api/runs//events", 400, "INVALID_RUN_ID");
  await failure("/api/runs/unknown/restart", 404, "ROUTE_NOT_FOUND");
  assert.deepEqual(await readdir(root), []);
});

test("only the configured loopback Host and Vite origin can read; no credentials or write preflights", async t => {
  const { root } = await fixture(t);
  const { send, port } = await api(t, root);
  const origin = "http://localhost:5173";
  const local = { Origin: origin, Host: `localhost:${port}` };
  const allowed = await send("/api/health", local);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.vary, "Origin");
  assert.equal(allowed.headers["access-control-allow-origin"], origin);
  assert.equal(allowed.headers["access-control-allow-credentials"], undefined);
  assert.equal((await send("/api/health")).headers["access-control-allow-origin"], undefined);
  for (const bad of ["null", "http://localhost:5174", "http://127.0.0.1:5173", `${origin}.invalid`]) {
    const res = await send("/api/health", { Origin: bad });
    assert.equal(res.status, 403);
    assert.equal(res.data.error.code, "FORBIDDEN");
    assert.equal(res.headers["access-control-allow-origin"], undefined);
  }
  for (const host of [`other.invalid:${port}`, "localhost:1", `localhost.example:${port}`]) {
    assert.equal((await send("/api/health", { Host: host, "X-Forwarded-Host": local.Host })).status, 403);
  }
  const preflight = (method: string) => send("/api/runs", { ...local, "Access-Control-Request-Method": method }, "OPTIONS");
  const ok = await preflight("GET");
  assert.equal(ok.status, 204);
  assert.equal(ok.text, "");
  assert.equal(ok.headers["access-control-allow-methods"], "GET");
  assert.equal((await preflight("POST")).status, 400);
  const post = await send("/api/runs", {}, "POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, "GET, OPTIONS");
  assert.equal(post.data.error.code, "METHOD_NOT_ALLOWED");
  assert.equal((await send("/api/runs", { "Content-Length": "1" }, "GET", "x")).data.error.code, "INVALID_REQUEST");
});

test("raw path tokens and query parameters are rejected before filesystem lookup", async t => {
  const { root } = await fixture(t);
  const { failure } = await api(t, root);
  for (const id of [".", "../other", "..\\other", "%2e%2e", "id%2Freport", "id%00", "%61", "%zz", "a\\b", "UPPER",
    "a.b", "_id", "a".repeat(81), "con", "aux", "nul", "com1", "lpt0", "~other", "latest/report"]) {
    await failure(`/api/runs/${id}`, 400, "INVALID_RUN_ID");
  }
  for (const query of ["", "limit=", "limit=0", "limit=-1", "limit=01", "limit=+1", "limit=1.5", "limit=101", "limit=1&",
    "limit=5&limit=5", "cursor=abc&cursor=def", "cursor=", "cursor=..", "cursor=nul", "cursor=%zz", "path=other"]) {
    await failure(`/api/runs?${query}`, 400, "INVALID_QUERY");
  }
  await failure("/api/runs/id/events?cursor=abc", 400, "INVALID_QUERY");
  for (const path of ["/api/health", "/api/runs/latest", "/api/runs/id", "/api/runs/id/report"]) {
    await failure(`${path}?limit=1`, 400, "INVALID_QUERY");
  }
  assert.deepEqual(route("/api/runs/id/events"), { name: "events", id: "id", query: { limit: 50 } });
  assert.deepEqual(route("/api/runs"), { name: "runs", query: { limit: 20 } });
  assert.deepEqual(errorResponse(new Error(root)), { status: 500, body: { error: {
    code: "INTERNAL_ERROR", message: "Internal server error." } } });
});

test("history pages are newest first with ASCII ties; latest is never a moving subresource alias", async t => {
  const { root } = await fixture(t);
  for (const id of ["z", "latest", "a-1"]) await publish(root, scanning(id));
  await publish(root, scanning("newer", "2026-02-01T00:00:00.000Z"));
  const { get, failure } = await api(t, root);
  const first = await get<"runs">("/api/runs?limit=2");
  assert.deepEqual(first.items.map(row => row.workflowRunId), ["newer", "a-1"]);
  assert.equal(first.nextCursor, "a-1");
  assert.ok(first.items.every(row => !("delivery" in row) && row.totals === null));
  const next = await get<"runs">(`/api/runs?limit=2&cursor=${first.nextCursor}`);
  assert.deepEqual(next.items.map(row => row.workflowRunId), ["latest", "z"]);
  assert.equal(next.nextCursor, null);
  assert.deepEqual(await get("/api/runs?cursor=z"), { items: [], nextCursor: null });
  assert.deepEqual(await get("/api/runs/latest"), await get("/api/runs/newer"));
  assert.equal((await get<"run">("/api/runs/~latest")).workflowRunId, "latest");
  assert.deepEqual(await get("/api/runs/~latest/tasks"), { workflowRunId: "latest", tasks: [] });
  await failure("/api/runs?cursor=removed", 409, "STALE_CURSOR");
});
