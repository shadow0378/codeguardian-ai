import assert from "node:assert/strict";
import test from "node:test";
import { unifiedDiff } from "@future-agi/omega-core";
import { createCodeRepairAgent } from "../index.js";
import { parseIntFixture } from "./fixtures.js";

for (const [name, before, after, line] of [
  ["literal without radix or final newline", "const n = parseInt('42');", "const n = Number.parseInt('42');", 1],
  ["nested fixed index and radix", "const hash = '0123456789abcdef0';\nconst v = (8 | (parseInt(hash[16], 16) & 3)).toString(16);\n",
    "const hash = '0123456789abcdef0';\nconst v = (8 | (Number.parseInt(hash[16], 16) & 3)).toString(16);\n", 2],
  ["CRLF, comments and spaces", "function f(s: string) {\r\n  return /* keep */ parseInt /* radix */ (s,  10); // ok\r\n}\r\n",
    "function f(s: string) {\r\n  return /* keep */ Number.parseInt /* radix */ (s,  10); // ok\r\n}\r\n", 2],
  ["one selected line with a multiline call", "parseInt('1');\nparseInt(\n  'ff', 16\n);\n",
    "parseInt('1');\nNumber.parseInt(\n  'ff', 16\n);\n", 2]
] as const) {
  test(`S7773 preserves ${name}`, async () => {
    const fixture = parseIntFixture(before, line);
    const repair = createCodeRepairAgent(fixture);
    const { outcome } = await repair(fixture.input);
    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome));
    assert.equal(repair.resolvePatch(outcome.change.patchRef), unifiedDiff("src/number.ts", before, after) + "\n");
    assert.deepEqual(await fixture.workspace.read(new AbortController().signal), Buffer.from(before));
  });
}

for (const [name, source, line = 1] of [
  ["parameter", "function f(parseInt: (s: string) => number) { return parseInt('1'); }"],
  ["local Number", "function f(Number: unknown) { return parseInt('1'); }"],
  ["later declaration", "const n = parseInt('1'); const Number = {};"],
  ["import", "import { parseInt } from './other'; parseInt('1');"],
  ["overload", "declare function parseInt(value: string): number; parseInt('1');"],
  ["destructuring", "const { parseInt } = other; parseInt('1');"],
  ["global assignment", "globalThis.parseInt = other; parseInt('1');"],
  ["Number mutation", "Number.parseInt = other; parseInt('1');"],
  ["computed global write", "this['Number'] = other; parseInt('1');"],
  ["dynamic scope", "with (scope) { parseInt('1'); }"],
  ["eval", "eval(text); parseInt('1');"],
  ["qualified", "Number.parseInt('1');"],
  ["member", "obj.parseInt('1');"],
  ["computed member", "obj['parseInt']('1');"],
  ["optional call", "parseInt?.('1');"],
  ["escaped identifier", "\\u0070arseInt('1');"],
  ["indirect call", "(0, parseInt)('1');"],
  ["alias", "const f = parseInt; f('1');"],
  ["string and comment", "const s = `parseInt('1')`; // parseInt('1')"],
  ["other function", "parseFloat('1');"],
  ["unresolved identifier", "parseInt(unknownInput, 10);"],
  ["dynamic argument", "parseInt(next(), 10);"],
  ["dynamic index", "const text = '34', i = 0; parseInt(text[i], 10);"],
  ["index on an object", "const data = { get 0() { return '1'; } }; parseInt(data[0], 10);"],
  ["dynamic radix", "parseInt('1', base);"],
  ["invalid radix", "parseInt('1', 37);"],
  ["spread", "parseInt(...args);"],
  ["invalid syntax", "parseInt('1';"],
  ["wrong line", "// parseInt('1')\nparseInt('1');", 1],
  ["argument line", "parseInt(\n  '1', 10);", 2]
] as const) {
  test(`S7773 refuses ${name}`, async () => {
    const fixture = parseIntFixture(source, line);
    const { outcome } = await createCodeRepairAgent(fixture)(fixture.input);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error.code, "NO_MATCH");
  });
}

test("S7773 counts every call on the line before filtering eligible arguments", async () => {
  for (const source of ["parseInt('1') + parseInt('2');", "parseInt('1') + parseInt(get());"]) {
    const fixture = parseIntFixture(source);
    const { outcome } = await createCodeRepairAgent(fixture)(fixture.input);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error.code, "AMBIGUOUS_REPAIR");
  }
});

test("S7773 requires a separate, matching fixture grant and scanner evidence before reading", async () => {
  const { input, workspace, offlineFixtureEvidence: evidence } = parseIntFixture("parseInt('1');");
  let reads = 0;
  const counted = { ...workspace, async read(signal: AbortSignal) { reads++; return workspace.read(signal); } };
  const finding = evidence.findings[0];
  const other = { ...finding, rule: "typescript:S1116" };
  for (const offlineFixtureEvidence of [undefined, { ...evidence, findings: [other] },
    { ...evidence, revision: "b".repeat(40) }, { ...evidence, run: { ...input.run, repository: "other" } },
    { ...evidence, findings: [finding, other] },
    { ...evidence, findings: [{ ...finding, issue: { ...finding.issue, line: 2 } }] }]) {
    const { outcome } = await createCodeRepairAgent({ workspace: counted, offlineFixtureEvidence })(input);
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error.code, "UNAUTHORISED_TASK");
  }
  const repair = createCodeRepairAgent({ workspace: counted, offlineFixtureEvidence: evidence });
  const forged = { ...input, task: { ...input.task, issue: { ...input.task.issue, line: 2 } } };
  assert.equal((await repair(forged)).outcome.status, "failed");
  assert.equal(reads, 0);
  const stale = createCodeRepairAgent({ workspace: { ...workspace, baseHash: "0".repeat(64) }, offlineFixtureEvidence: evidence });
  const { outcome } = await stale(input);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error.code, "STALE_SOURCE");
});

test("S7773 cannot expand file scope", async () => {
  for (const path of ["number.js", "number.tsx", "types.d.ts", "auth.ts", "number.md", "number.txt"]) {
    const fixture = parseIntFixture("parseInt('1');", 1, path);
    assert.equal((await createCodeRepairAgent(fixture)(fixture.input)).outcome.status, "failed", path);
  }
});
