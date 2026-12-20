import { isDeepStrictEqual } from "node:util";
import { unifiedDiff } from "@future-agi/omega-core";
import ts from "typescript";
import { parseIntObjective } from "../parse-int-policy.js";
import { declaredIn, parseIntSource, standardGlobals, staticArguments, unsafeBinding } from "../parse-int-source.js";
import { sha256 } from "../code-repair/index.js";
import { checkPath } from "../code-repair/workspace.js";
import { isTaskInput } from "../code-repair/omega.js";
import { snapshot, VerificationFailure, type Snapshot, type VerificationInput, type VerificationSource } from "./workspace.js";

export function checkIdentity(input: VerificationInput, source: VerificationSource): void {
  if (!input || typeof input !== "object") throw new VerificationFailure("INVALID_INPUT", "Missing verification input.");
  const { change, ...request } = input;
  const { task } = request;
  if (!isTaskInput(request) || !isDeepStrictEqual(request, source.workspace.authorised) ||
      !["pending", "running", "retrying"].includes(task.status) || task.retryCount > task.maxRetries ||
      !["low", "medium"].includes(task.issue.severity)) {
    throw new VerificationFailure("UNAUTHORISED_TASK", "Run, revision or task does not match the authorised attempt.");
  }
  if (!change || typeof change.patchRef !== "string" || !/^patch:sha256:[a-f0-9]{64}$/.test(change.patchRef) ||
      typeof change.summary !== "string" || !change.summary.trim() || change.summary.length > 4096 ||
      Object.keys(change).some(key => !["patchRef", "summary", "changedFiles"].includes(key)) ||
      !isDeepStrictEqual(change, source.candidate)) {
    throw new VerificationFailure("INVALID_CANDIDATE", "Expected the exact non-preview candidate supplied by Code Repair.");
  }
}

export function checkScope({ task, change }: VerificationInput): void {
  const path = task.issue.filePath;
  try { checkPath(path); } catch {
    throw new VerificationFailure("UNSAFE_PATH", "Target is not permitted by repair policy.");
  }
  if (!isDeepStrictEqual(change.changedFiles, [path])) {
    throw new VerificationFailure("UNAUTHORISED_FILE", "Only the authorised issue file may change.");
  }
}

function invalidPatch(): never {
  throw new VerificationFailure("INVALID_PATCH", "Patch digest, headers or source context do not match.");
}

// Accept only Agent 3's single-file, single-hunk unified diff. Preserve CR and
// the missing-final-newline marker. Never interpret a patch path as a host path.
export function applyPatch(input: VerificationInput, base: Snapshot, patch: string | undefined): Snapshot {
  if (!patch) throw new VerificationFailure("MISSING_PATCH", "Restore the original repair artifact before verification.");
  if (typeof patch !== "string" || patch.length > 512 * 1024) invalidPatch();
  const { run, task, change } = input;
  const digest = sha256(JSON.stringify([run.workflowRunId, task.taskId, task.retryCount, run.baseCommit, base.hash, patch]));
  if (change.patchRef !== `patch:sha256:${digest}`) invalidPatch();
  const header = `diff --git a/${base.path} b/${base.path}\n--- a/${base.path}\n+++ b/${base.path}\n`;
  if (!patch.startsWith(header) || !patch.endsWith("\n")) invalidPatch();
  const rows = patch.slice(header.length, -1).split("\n");
  const hunk = /^@@ -(\d+),\d+ \+\d+,\d+ @@$/.exec(rows[0]);
  if (!hunk) invalidPatch();
  const start = Number(hunk[1]) - 1;
  const lines = base.text.split(/(?<=\n)/);
  if (start < 0 || start >= lines.length) invalidPatch();
  let cursor = start;
  const replacement: string[] = [];
  for (let i = 1; i < rows.length; i++) {
    const operation = rows[i][0];
    if (![" ", "-", "+"].includes(operation)) invalidPatch();
    const noEol = rows[i + 1] === "\\ No newline at end of file";
    const line = rows[i].slice(1) + (noEol ? "" : "\n");
    if (noEol) i++;
    if (operation !== "+" && lines[cursor++] !== line) invalidPatch();
    if (operation !== "-") replacement.push(line);
  }
  const text = [...lines.slice(0, start), ...replacement, ...lines.slice(cursor)].join("");
  // Re-encoding rejects incorrect counts, additional hunks, and ambiguous encodings.
  if (text === base.text || `${unifiedDiff(base.path, base.text, text)}\n` !== patch) invalidPatch();
  return snapshot(base.path, text);
}

function unexpected(): never {
  throw new VerificationFailure("UNEXPECTED_CHANGE", "Edit does not implement the authorised objective at the expected location.");
}

function verifyDeclaration(source: string, end: number, trim: boolean): void {
  const file = ts.createSourceFile("snapshot.ts", source, ts.ScriptTarget.Latest);
  const eligible = file.statements.some((node, i) => {
    if (!ts.isVariableStatement(node) || source[node.end - 1] !== ";") return false;
    if (trim) return node.end === end;
    const next = file.statements[i + 1];
    return next && ts.isEmptyStatement(next) && next.getStart(file) === end && !source.slice(node.end, end).trim();
  });
  if (!eligible) unexpected();
}

// Recognize the actual delta, not the repair agent's strategy or summary. The prefix
// and suffix comparison covers all arguments, trivia, line endings and unrelated bytes.
function verifyParseInt(before: string, after: string, line: number): void {
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  if (!before.startsWith("parseInt", at) || !after.startsWith("Number.parseInt", at) ||
      after.slice(at + "Number.".length) !== before.slice(at)) unexpected();

  const base = parseIntSource(before);
  if (!base || base.file.getLineAndCharacterOfPosition(at).line + 1 !== line) unexpected();
  let matches = 0;
  const inspectBase = (node: ts.Node): void => {
    if (unsafeBinding(node)) unexpected();
    if (ts.isIdentifier(node) && node.text === "parseInt" &&
        base.file.getLineAndCharacterOfPosition(node.getStart()).line + 1 === line) {
      const call = node.parent;
      if (node.getStart() !== at || !ts.isCallExpression(call) || call.expression !== node ||
          !standardGlobals(base.checker, node) || !staticArguments(base.checker, call)) unexpected();
      matches++;
    }
    node.forEachChild(inspectBase);
  };
  inspectBase(base.file);
  if (matches !== 1) unexpected();

  const candidate = parseIntSource(after);
  if (!candidate) unexpected();
  const qualified = (node: ts.Node): boolean | undefined => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.getStart() === at && node.expression.getText() === "Number.parseInt") {
      const { checker } = candidate;
      return declaredIn(checker.getSymbolAtLocation(node.expression.expression), "/lib.es5.d.ts") &&
        declaredIn(checker.getSymbolAtLocation(node.expression.name), "/lib.es2015.core.d.ts");
    }
    return node.forEachChild(qualified);
  };
  if (!qualified(candidate.file)) unexpected();
}

function inMarkdownCode(rows: string[], index: number, old: string): boolean {
  let fence = "";
  for (const row of rows.slice(0, index)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(row)?.[1];
    if (!fence && marker) fence = marker;
    else if (fence && row.trim().startsWith(fence) && new Set(row.trim()).size === 1) fence = "";
  }
  return Boolean(fence) || /^(?: {4}|\s*\t|\s*~{3})/.test(old) || /[`<>]/.test(old);
}

function verifyProse(objective: string, old: string, edited: string): void {
  const match = /^replace "(\w[\w .,'-]{0,79})" with "(\w[\w .,'-]{0,79})"\.?$/i.exec(objective);
  if (!match && !/^fix (?:documentation )?typo\.?$/i.test(objective)) unexpected();
  const from = match?.[1] ?? "teh";
  const to = match?.[2] ?? "the";
  if (from.endsWith(" ") || to.endsWith(" ") || !/^[ A-Za-z0-9.,!?'’():;-]+$/.test(old)) unexpected();
  let matches = 0;
  for (let at = old.indexOf(from); at >= 0; at = old.indexOf(from, at + 1)) {
    if (/\w/.test(old[at - 1] ?? "") || /\w/.test(old[at + from.length] ?? "")) continue;
    if (++matches > 1 || edited !== old.slice(0, at) + to + old.slice(at + from.length)) unexpected();
  }
  if (matches !== 1) unexpected();
}

export function verifyEdit({ task }: VerificationInput, base: Snapshot, candidate: Snapshot): number {
  const before = base.text.split("\n");
  const after = candidate.text.split("\n");
  const changed = before.flatMap((line, i) => line === after[i] ? [] : [i]);
  if (before.length !== after.length || changed.length !== 1) unexpected();
  const i = changed[0];
  if (task.issue.line !== undefined && task.issue.line !== i + 1) unexpected();
  const old = before[i].replace(/\r$/, "");
  const edited = after[i].replace(/\r$/, "");
  const objective = task.objective.trim();
  const offset = before.slice(0, i).join("\n").length + (i ? 1 : 0);
  const isTs = /\.ts$/i.test(base.path);
  if (/\.md$/i.test(base.path) && inMarkdownCode(before, i, old)) unexpected();
  if (task.objective === parseIntObjective) {
    if (!isTs || task.issue.filePath !== base.path || candidate.path !== base.path || task.issue.line !== i + 1) unexpected();
    verifyParseInt(base.text, candidate.text, i + 1);
  } else if (/^(?:trim|remove) trailing whitespace\.?$/i.test(objective)) {
    if (!edited || edited !== old.trimEnd() || !/^[ \t]+$/.test(old.slice(edited.length))) unexpected();
    if (/\.md$/i.test(base.path) && (old.endsWith("  ") || edited.endsWith("\\"))) unexpected();
    if (isTs) verifyDeclaration(base.text, offset + edited.length, true);
  } else if (isTs) {
    const pos = old.trimEnd().length - 1;
    if (!/^remove (?:a )?redundant empty (?:typescript )?statement\.?$/i.test(objective) ||
        old[pos] !== ";" || edited !== old.slice(0, pos) + old.slice(pos + 1)) unexpected();
    verifyDeclaration(base.text, offset + pos, false);
  } else {
    verifyProse(objective, old, edited);
  }
  return i + 1;
}
