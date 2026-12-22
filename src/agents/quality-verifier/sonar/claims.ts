import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha256 } from "../../code-repair/workspace.js";
import { isDigest } from "../project/policy.js";
import { identifier } from "./binding.js";
import { profile } from "./scanner.js";

// Trusted host configuration, never a field of an observation request. One store for the entire main context.
export interface BaselineClaimStore {
  readonly parent: string;
  readonly id: string;
}

type Terminal = "complete" | "failed" | "blocked";
interface Owner { execution: string; request: string; owner: string }

function invalid(): never {
  throw new Error("Baseline claim unavailable.");
}

function location(parent: string, create: boolean) {
  if (!isAbsolute(parent) || /^[/\\]{2}/.test(parent) || !lstatSync(parent).isDirectory() || realpathSync(parent) !== parent) invalid();
  const root = join(parent, "sonar-baseline-claims");
  if (create) mkdirSync(root, { mode: 0o700 }); // Exclusive provisioning. Never recreate a missing database on observation.
  const dir = lstatSync(root);
  if (!dir.isDirectory() || realpathSync(root) !== root || (process.platform !== "win32" && (dir.mode & 0o077))) invalid();
  const file = join(root, "claims.sqlite");
  if (!create) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || realpathSync(file) !== file) invalid();
  }
  return file;
}

function transaction<T>(file: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close(); // Rolls back any unfinished transaction, without releasing a committed claim.
  }
}

const seed = (id: string) => sha256(JSON.stringify(["baseline-claims/v1", id, profile.properties["sonar.organization"],
  profile.properties["sonar.projectKey"], profile.context]));

/** Explicit one-time host provisioning. Retain the returned identity independently across restarts. */
export function provisionBaselineClaims(parent: string): BaselineClaimStore {
  const id = sha256(randomUUID());
  transaction(location(parent, true), db => {
    db.exec(`CREATE TABLE ledger (position INTEGER PRIMARY KEY, execution TEXT, request TEXT, owner TEXT, state TEXT) STRICT;
      CREATE TABLE checkpoint (size INTEGER NOT NULL, digest TEXT NOT NULL) STRICT`);
    db.prepare("INSERT INTO checkpoint VALUES (0, ?)").run(seed(id));
  });
  return Object.freeze({ parent, id });
}

function link(previous: string, position: number, row: Owner, state: string) {
  return sha256(JSON.stringify([previous, position, row.execution, row.request, row.owner, state]));
}

function same(a: Owner | undefined, b: Owner) {
  return a?.execution === b.execution && a.request === b.request && a.owner === b.owner;
}

type EvidenceId = `task:${string}` | `analysis:${string}`;

// Validate history inside the same writer transaction as admission or completion. No expiry-based takeover.
function transition(store: BaselineClaimStore, next: Owner, action: "claimed" | "check" | Terminal | EvidenceId) {
  if (!isDigest(store.id)) invalid();
  return transaction(location(store.parent, false), db => {
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") invalid();
    const checkpoint = db.prepare("SELECT * FROM checkpoint").all();
    const executions = new Set<string>();
    const requests = new Set<string>();
    const evidence = new Set<string>();
    let phase: "task" | "analysis" | "captured" = "task";
    let active: Owner | undefined;
    let blocked = false;
    let size = 0;
    let digest = seed(store.id);
    for (const row of db.prepare("SELECT * FROM ledger ORDER BY position").iterate()) {
      const { position, execution, request, owner, state } = row;
      if (blocked || position !== ++size || !isDigest(execution) || !isDigest(request) || !isDigest(owner) || typeof state !== "string") invalid();
      const identity = { execution, request, owner };
      if (state === "claimed") {
        if (active || executions.has(execution) || requests.has(request)) invalid();
        executions.add(execution);
        requests.add(request);
        active = identity;
        phase = "task";
      } else if (/^(task|analysis):[a-f0-9]{64}$/.test(state)) {
        if (!same(active, identity) || !state.startsWith(`${phase}:`) || evidence.has(state)) invalid();
        evidence.add(state);
        phase = phase === "task" ? "analysis" : "captured";
      } else {
        blocked = state === "blocked";
        if (!same(active, identity) || (!blocked && state !== "complete" && state !== "failed")) invalid();
        active = undefined;
      }
      digest = link(digest, size, identity, state);
    }
    if (checkpoint.length !== 1 || checkpoint[0].size !== size || checkpoint[0].digest !== digest) invalid();
    if (action === "claimed") {
      if (executions.has(next.execution) || requests.has(next.request)) return false;
      if (active || blocked) invalid();
    } else if (!same(active, next)) invalid();
    if (action.includes(":")) {
      if (!action.startsWith(`${phase}:`)) invalid();
      if (evidence.has(action)) return false;
    }
    if (action !== "check") {
      db.prepare("INSERT INTO ledger VALUES (?, ?, ?, ?, ?)").run(++size, next.execution, next.request, next.owner, action);
      db.prepare("UPDATE checkpoint SET size = ?, digest = ?").run(size, link(digest, size, next, action));
    }
    return true;
  });
}

/** Only the acquiring closure can finish. A crash leaves a committed, destination-wide barrier. */
export function claimBaseline(location: BaselineClaimStore, operationId: string, request: string) {
  if (!identifier(operationId) || !isDigest(request)) invalid();
  const store = { parent: location.parent, id: location.id };
  const identity = { execution: sha256(operationId), request, owner: sha256(randomUUID()) };
  if (!transition(store, identity, "claimed")) return;
  return Object.freeze({
    check() { transition(store, identity, "check"); },
    reserve(kind: "task" | "analysis", id: string) {
      if ((kind !== "task" && kind !== "analysis") || !identifier(id)) invalid();
      return transition(store, identity, `${kind}:${sha256(id)}`);
    },
    finish(state: Terminal) {
      if (state !== "complete" && state !== "failed" && state !== "blocked") invalid();
      transition(store, identity, state);
    }
  });
}
