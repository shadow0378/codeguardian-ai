import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { sha256 } from "../../agents/code-repair/workspace.js";
import { demoTarget } from "../../workflow/offline.js";
import type { RunState } from "../../workflow/types.js";
import { reportingConfig } from "../config.js";
import type { Responses } from "../contracts.js";
import type { ErrorCode } from "../errors.js";
import { createReportingServer } from "../server.js";

export async function api(t: TestContext, runsRoot: string, emailRoot = join(runsRoot, ".mail")) {
  const config = { ...reportingConfig({}), runsRoot, emailRoot };
  const server = createReportingServer(config);
  server.listen(0, config.host);
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;
  async function send(path: string, headers: Record<string, string> = {}, method = "GET", body?: string) {
    // Preserve the unnormalized target for traversal tests.
    const req = request({ host: config.host, port, method, path, headers, agent: false });
    const response = once(req, "response");
    req.end(body);
    const [res] = await response;
    let text = "";
    for await (const chunk of res.setEncoding("utf8")) text += chunk;
    assert.equal(res.headers["cache-control"], "no-store");
    if (text) assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
    return { status: res.statusCode, headers: res.headers, data: text ? JSON.parse(text) : undefined, text };
  }
  async function get<K extends keyof Responses>(path: string): Promise<Responses[K]> {
    const res = await send(path);
    assert.equal(res.status, 200, `${path}: ${res.text}`);
    return res.data;
  }
  async function failure(path: string, status: number, code: ErrorCode) {
    const res = await send(path);
    assert.equal(res.status, status, path);
    assert.equal(res.data.error.code, code, path);
    assert.equal(typeof res.data.error.message, "string");
    assert.deepEqual(Object.keys(res.data), ["error"]);
    assert.deepEqual(Object.keys(res.data.error).sort((a, b) => a.localeCompare(b, "en")), ["code", "message"]);
    assert.ok(!res.text.includes(runsRoot));
  }
  return { send, get, failure, port, emailRoot };
}

export function scanning(workflowRunId: string, startedAt = "2026-01-05T00:00:00.000Z"): RunState {
  const { repository, baseCommit, branch } = demoTarget;
  return { version: 1, mode: "live", status: "running", stage: "scan", branch, cursor: 0,
    artifacts: [], exclusions: [], logs: [], delivery: "disabled",
    checkpoint: { id: randomUUID(), createdAt: startedAt, phase: "after_superstep",
      run: { workflowId: "codeguardian-night-shift", workflowRunId, repository, baseCommit, startedAt, traceId: "b".repeat(32) },
      issues: [], tasks: [], repairs: [], verifications: [], events: [], nextStep: { agent: "repository-scanner" } } };
}

export async function publish(root: string, state: RunState, id = state.checkpoint.run.workflowRunId) {
  const directory = join(root, id);
  await mkdir(directory, { recursive: true });
  const file = join(directory, "checkpoint.json");
  const digest = sha256(JSON.stringify(state));
  await writeFile(file, JSON.stringify({ digest, state }));
  return file;
}
