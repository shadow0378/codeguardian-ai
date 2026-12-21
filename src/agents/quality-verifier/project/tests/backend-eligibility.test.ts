import assert from "node:assert/strict";
import test from "node:test";
import { reviewedInput } from "../../../../workflow/tests/revision-fixture.js";
import { qualifyParseInt } from "../../../code-repair/parse-int.js";
import { verifyEdit } from "../../candidate.js";
import { snapshot } from "../../workspace.js";
import { reconstructBackend } from "../backend.js";
import { repairTarget } from "../backend-inventory.js";
import { backendFixture, edited } from "./backend-fixture.js";

// Hand-authored examples only. Neither the real planner source nor a real issue is an input.
const call = "export const value = (parseInt(digits[1], 16) & 3);\n";
const unresolved = "import { digest } from './other.js';\nconst digits = digest('input');\n" + call;
function structural(before: string, after: string, line: number) {
  const { run, task } = reviewedInput();
  const input = { run, task: { ...task, issue: { ...task.issue, filePath: repairTarget, line } },
    change: { patchRef: "not-used-by-structural-check", changedFiles: [repairTarget], summary: "Fixture" } };
  return verifyEdit(input, snapshot(repairTarget, before), snapshot(repairTarget, after));
}

test("a global call indexed into a locally typed string is independently recognizable", () => {
  const before = "function digitsFor(): string { return 'af'; }\nconst digits = digitsFor();\n" + call;
  const after = before.replace("parseInt", "Number.parseInt");
  assert.equal(qualifyParseInt(before, 3).after, after);
  assert.equal(structural(before, after, 3), 3);
});

for (const [name, before, line] of [
  ["import-derived indexed value", unresolved, 3],
  ["unknown type", "declare const digits: unknown;\n" + call, 2],
  ["shadowed callee", "function f(parseInt: (s: string) => number) { return parseInt('1'); }", 1],
  ["later Number declaration", "parseInt('1');\nconst Number = {};", 1],
  ["ambient augmentation", "declare global { interface NumberConstructor {} }\nparseInt('1');", 2],
  ["ambiguous calls", "parseInt('1') + parseInt('2');", 1],
  ["optional call", "parseInt?.('1');", 1],
  ["dynamic radix", "parseInt('1', radix);", 1],
  ["comment only", "// parseInt('1');", 1]
] as const) {
  test(`both S7773 checks refuse ${name}`, () => {
    const after = before.replace("parseInt(", "Number.parseInt(").replace("parseInt?.", "Number.parseInt?.");
    assert.throws(() => qualifyParseInt(before, line));
    assert.throws(() => structural(before, after, line), { code: "UNEXPECTED_CHANGE" });
  });
}

test("a correctly bound patch does not authorize unresolved types or a second change", async t => {
  for (const options of [
    { before: unresolved, after: unresolved.replace("parseInt", "Number.parseInt"), line: 3 },
    { after: edited.replace("digits[4]", "digits[3]") },
    { after: edited.replace("café42", "café43") }
  ]) {
    const { host, input } = await backendFixture(t, options);
    await assert.rejects(reconstructBackend(host, input), { code: "INVALID_BACKEND_INPUT" });
  }
});
