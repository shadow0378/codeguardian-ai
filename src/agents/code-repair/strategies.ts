import ts from "typescript";
import type { MaintenanceTask } from "../../types.js";
import { parseIntObjective } from "../parse-int-policy.js";
import { qualifyParseInt } from "./parse-int.js";
import { RepairFailure } from "./workspace.js";

type Edit = { start: number; end: number; replacement: string };

// Only touch complete, explicitly terminated top-level variable statements.
// A semicolon belonging to a loop, an if body, a string, or an ASI guard
// must never be mistaken for a redundant statement.
function typescriptTargets(source: string, trim: boolean): Set<number> {
  const file = ts.createSourceFile("snapshot.ts", source, ts.ScriptTarget.Latest);
  const targets = new Set<number>();
  file.statements.forEach((node, index) => {
    const declaration = trim ? node : file.statements[index - 1];
    if (!declaration || !ts.isVariableStatement(declaration) || source[declaration.end - 1] !== ";") return;
    if (trim) targets.add(node.end);
    else if (ts.isEmptyStatement(node) && /^\s*$/.test(source.slice(declaration.end, node.getStart(file)))) {
      targets.add(node.getStart(file));
    }
  });
  return targets;
}

export function propose(task: MaintenanceTask, source: string): { after: string; summary: string } {
  const { filePath, line } = task.issue;
  const typescript = /\.ts$/i.test(filePath);
  const markdown = /\.md$/i.test(filePath);
  if (typescript && line !== undefined && task.objective === parseIntObjective) return qualifyParseInt(source, line);
  const objective = task.objective.trim();
  const trim = /^(?:remove|trim) trailing whitespace\.?$/i.test(objective);
  const redundant = /^remove (?:a )?redundant empty (?:typescript )?statement\.?$/i.test(objective);
  const typo = /^fix (?:documentation )?typo\.?$/i.test(objective);
  const replacement = /^replace "(\w[\w .,'-]{0,79})" with "(\w[\w .,'-]{0,79})"\.?$/i.exec(objective);
  if (!(trim || (typescript ? redundant : (typo || replacement)))) {
    throw new RepairFailure("UNSUPPORTED_TASK", "Objective is not a supported low-risk repair.");
  }
  const from = replacement?.[1] ?? "teh";
  const to = replacement?.[2] ?? "the";
  const positions = typescript ? typescriptTargets(source, trim) : undefined;
  const edits: Edit[] = [];
  let offset = 0;
  let fence = "";
  for (const [i, raw] of source.split("\n").entries()) {
    const text = raw.replace(/\r$/, "");
    const start = offset;
    offset += raw.length + 1;
    if (markdown) {
      const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
      if (marker && !fence) fence = marker;
      else if (fence && text.trim().startsWith(fence) && new Set(text.trim()).size === 1) fence = "";
      if (marker || fence || /^(?: {4}|\s*\t)/.test(text) || /[`<>]/.test(text)) continue;
    }
    if (line !== undefined && i + 1 !== line) continue;
    if (trim) {
      const end = text.trimEnd().length;
      if (!end || end === text.length || !/^[ \t]+$/.test(text.slice(end))) continue;
      if (markdown && (text.endsWith("  ") || text[end - 1] === "\\")) continue;
      if (!positions || positions.has(start + end)) edits.push({ start: start + end, end: start + text.length, replacement: "" });
    } else if (redundant) {
      const semicolon = start + text.trimEnd().length - 1;
      if (positions?.has(semicolon)) edits.push({ start: semicolon, end: semicolon + 1, replacement: "" });
    } else if (from !== to && !from.endsWith(" ") && !to.endsWith(" ") && /^[ A-Za-z0-9.,!?'’():;-]+$/.test(text)) {
      for (let at = text.indexOf(from); at >= 0; at = text.indexOf(from, at + 1)) {
        if (/\w/.test(text[at - 1] ?? "") || /\w/.test(text[at + from.length] ?? "")) continue;
        edits.push({ start: start + at, end: start + at + from.length, replacement: to });
        if (edits.length > 1) break;
      }
    }
    if (edits.length > 1) break;
  }
  if (!edits.length) throw new RepairFailure("NO_MATCH", "No eligible change matches the authorised source.");
  if (edits.length !== 1) throw new RepairFailure("AMBIGUOUS_REPAIR", "Specify one unambiguous repair location.");
  const edit = edits[0];
  const summary = trim ? "Removed unnecessary trailing whitespace without changing meaningful spacing."
    : redundant ? "Removed an empty statement after an explicitly terminated TypeScript declaration."
    : typo ? "Corrected the documentation typo 'teh' to 'the'." : "Replaced the unique authorised text in documentation.";
  return { after: source.slice(0, edit.start) + edit.replacement + source.slice(edit.end), summary };
}
