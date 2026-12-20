import ts from "typescript";
import { parseIntSource, standardGlobals, staticArguments, unsafeBinding } from "../parse-int-source.js";
import { RepairFailure } from "./workspace.js";

function noMatch(): never {
  throw new RepairFailure("NO_MATCH", "Expected an unambiguous global parseInt call at the authorised line.");
}

export function qualifyParseInt(source: string, line: number) {
  const scope = parseIntSource(source);
  if (!scope) noMatch();
  const { file, checker } = scope;
  const calls: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    if (unsafeBinding(node)) noMatch();
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "parseInt" &&
        file.getLineAndCharacterOfPosition(node.expression.getStart(file)).line + 1 === line) calls.push(node);
    node.forEachChild(visit);
  }
  visit(file);
  if (calls.length > 1) throw new RepairFailure("AMBIGUOUS_REPAIR", "Multiple parseInt calls on the authorised line.");
  const call = calls[0];
  if (!call || !ts.isIdentifier(call.expression) || call.expression.getText(file) !== "parseInt" ||
      !standardGlobals(checker, call.expression) || !staticArguments(checker, call)) noMatch();
  const start = call.expression.getStart(file);
  return {
    after: source.slice(0, start) + "Number." + source.slice(start),
    summary: "Qualified one global parseInt call as Number.parseInt."
  };
}
