import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { branches, history, offline, page } from "../../integrations/sonarqube/fixtures/analysis.js";
import { demoFinding, offlineDemo } from "../offline.js";
import type { RunState } from "../types.js";

export async function fixture(t: TestContext, rows: unknown[] = [demoFinding]) {
  const root = await mkdtemp(join(tmpdir(), "guardian-night-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { calls, transport } = offline(branches, history, page(rows), branches, history);
  const options = { ...offlineDemo(), transport, root };
  async function read(id: string): Promise<RunState> {
    return JSON.parse(await readFile(join(root, id, "checkpoint.json"), "utf8")).state;
  }
  return { root, options, calls, read };
}
