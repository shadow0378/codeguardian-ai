// Test-only data. Neither the live agent nor the HTTP integration imports this module.
import { randomUUID } from "node:crypto";
import type { RunContext } from "../../../types.js";
import type { SonarOptions } from "../client.js";

export const branch = "feature/fixture";
export const project = "fixture:project";
export const organization = "fixture-org";
export const run: RunContext = Object.freeze({
  workflowId: "maintenance", workflowRunId: "run-1", traceId: "trace-1",
  repository: "test-repo", baseCommit: "a".repeat(40), startedAt: "2026-01-05T00:00:00.000Z"
});

export const branches = { branches: [{ name: branch, type: "LONG", analysisDate: run.startedAt }] };
export const analysis = { key: "analysis-1", revision: run.baseCommit, date: run.startedAt };
export const history = { analyses: [analysis] };
export const smell = {
  key: "AZfixture1", type: "CODE_SMELL", severity: "MAJOR", message: "Remove the unused import.",
  project, organization, component: `${project}:src\\main.ts`, line: 7,
  creationDate: "2026-01-03T10:45:00+0100", updateDate: "2026-01-04T09:00:00+0000"
};
export const bug = {
  key: "070ba209-809c-41fc-9c68-efec0db610b7", type: "BUG", message: "Handle an empty input.",
  project, component: `${project}:src/input.ts`, textRange: { startLine: 42 },
  impacts: [{ softwareQuality: "RELIABILITY", severity: "HIGH" }], updateDate: smell.updateDate
};

export function page(issues: unknown[], pageIndex = 1, total = issues.length, pageSize = 100) {
  return { paging: { pageIndex, pageSize, total }, issues };
}

export function offline(...responses: unknown[]) {
  // Ephemeral marker only: the fixtures and all expected scan results are deterministic.
  const env = { SONAR_TOKEN: randomUUID(), SONAR_PROJECT_KEY: project, SONAR_ORGANIZATION: organization };
  const calls: { url: URL; authorized: boolean; method?: string; redirect?: string }[] = [];
  const transport: NonNullable<SonarOptions["transport"]> = {
    env,
    async fetch(input, init) {
      calls.push({
        url: new URL(String(input)), method: init?.method, redirect: init?.redirect,
        authorized: new Headers(init?.headers).get("authorization") === `Bearer ${env.SONAR_TOKEN}`
      });
      if (!responses.length) throw new Error("Unexpected fixture request");
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next instanceof Response ? next : Response.json(next);
    }
  };
  return { branch, transport, calls };
}
