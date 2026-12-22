import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../../code-repair/workspace.js";
import type { FrameworkEvidence } from "./backend-evidence.js";
import { evidenceLimits, type BackendExecution, type ReviewedNode } from "./backend-execution.js";
import type { Problem } from "./evidence.js";

type File = FrameworkEvidence["files"][number];
type Status = File["status"];
type Entry = BackendExecution["manifest"]["files"][number];
type Open = { token: number; name: string; id: string | null; children: number; failed: boolean };

/** Sibling ordinal is relative to this parent, not a runtime testId or a global completion counter. */
export function fixtureNodeId(path: string, parent: string | null, name: string, ordinal: number) {
  return sha256(JSON.stringify(["fixture-node/v1", path, parent, name, ordinal]));
}

function invalid(): never {
  throw new Error("Invalid structured test events.");
}

// The ordered Node report stream is depth first even when test execution overlaps. The outer
// synthetic suite is a file envelope; it is neither a reviewed node nor a counted container.
export function collectFramework(identity: FrameworkEvidence["identity"], entries: readonly Entry[],
                                 { data, exitCode }: { data: unknown[]; exitCode: number }): FrameworkEvidence | Problem {
  const summary = { total: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0, todo: 0, incomplete: 0,
    containers: 0, failedContainers: 0 };
  const native = { tests: 0, failed: 0, passed: 0, cancelled: 0, skipped: 0, todo: 0, topLevel: 0, suites: 0 };
  const files: File[] = [];
  const pending = new Map(entries.map(entry => [entry.path, entry]));
  const tokens = new Set<number>();
  const stack: Open[] = [];
  let nodes = new Map<string, ReviewedNode & { container: boolean }>();
  let file: File | undefined;
  let complete = false;
  try {
    if (data.length > 2 * (evidenceLimits.nodes + entries.length) + 1) invalid();
    for (const row of data) {
      if (!Array.isArray(row) || complete) invalid();
      const [type, token, depth, name, kind, status] = row;
      if (type === "summary") {
        if (stack.length || file) return "INCOMPLETE";
        if (pending.size) return "TEST_COUNT_CHANGED";
        if (row.length !== 2 || !isDeepStrictEqual(token, native) ||
            exitCode !== (files.some(item => item.status === "failed") ? 1 : 0)) invalid();
        complete = true;
        continue;
      }
      if (!Number.isSafeInteger(token) || token < 1 || typeof name !== "string" || name.length > 256) invalid();
      if (type === "start") {
        if (row.length !== 4 || tokens.has(token) || depth !== stack.length || depth > evidenceLimits.depth) invalid();
        tokens.add(token);
        let id: string | null = null;
        if (!depth) {
          const entry = pending.get(name);
          if (!entry) return "TEST_INVENTORY_CHANGED";
          pending.delete(name);
          native.topLevel++;
          nodes = new Map(entry.nodes.map(node => [node.id, node]));
          file = { path: entry.path, digest: entry.digest, started: true, completed: false, status: "incomplete", events: [] };
        } else {
          const parent = stack[depth - 1];
          if (!file) invalid();
          id = fixtureNodeId(file.path, parent.id, name, parent.children++);
          const node = nodes.get(id);
          if (!node || node.parent !== parent.id) return "TEST_INVENTORY_CHANGED";
          file.events.push({ type: "start", id, parent: parent.id, kind: node.kind });
        }
        stack.push({ token, name, id, children: 0, failed: false });
        continue;
      }
      const current = stack.pop();
      if (type !== "end" || row.length !== 6 || !file || !current || depth !== stack.length ||
          current.token !== token || current.name !== name || (current.failed && status !== "failed")) invalid();
      if (kind === "suite") native.suites++;
      else if (kind === "test" && (status === "passed" || status === "failed" || status === "cancelled" ||
                                   status === "skipped" || status === "todo")) {
        native.tests++;
        native[status as Exclude<Status, "incomplete">]++;
      } else invalid();
      if (!current.id) {
        if (nodes.size) return "INCOMPLETE";
        if (kind !== "suite" || (status !== "passed" && status !== "failed")) invalid();
        file.completed = true;
        file.status = status;
        files.push(file);
        file = undefined;
        continue;
      }
      const node = nodes.get(current.id);
      if (!node || node.kind !== kind || node.container !== (current.children > 0)) invalid();
      nodes.delete(current.id);
      if (node.container) {
        if (status !== "passed" && status !== "failed") return "INCOMPLETE";
        summary.containers++;
        if (status === "failed") summary.failedContainers++;
      } else {
        summary.total++;
        summary[status as Status]++;
      }
      if (status === "failed" || status === "cancelled") stack[depth - 1].failed = true;
      file.events.push({ type: "end", id: current.id, status });
    }
    if (!complete) return "INCOMPLETE";
    return { kind: "offline-framework/v1", identity, files, summary, complete, truncated: false };
  } catch {
    return "INVALID_RESULTS";
  }
}
