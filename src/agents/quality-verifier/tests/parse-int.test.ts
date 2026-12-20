import assert from "node:assert/strict";
import test from "node:test";
import { unifiedDiff } from "@future-agi/omega-core";
import { parseIntFixture } from "../../code-repair/tests/fixtures.js";
import { createQualityVerifier } from "../index.js";
import { check, failed, recordedCandidate } from "./fixtures.js";

// No invocation of Code Repair: even adversarial edits have a consistent hash and patch.
function recorded(before: string, after: string, line = 1) {
  const { workspace, offlineFixtureEvidence } = parseIntFixture(before, line);
  const patch = unifiedDiff(workspace.authorised.task.issue.filePath, before, after) + "\n";
  const { input, options } = recordedCandidate(workspace, patch);
  return { input, options: { ...options, offlineFixtureEvidence } };
}

const original = "const n = parseInt('42', 10);\n";
const qualified = "const n = Number.parseInt('42', 10);\n";

for (const [name, before, after, line = 1] of [
  ["changed argument", original, "const n = Number.parseInt('43', 10);\n"],
  ["changed radix", original, "const n = Number.parseInt('42', 16);\n"],
  ["missing radix", original, "const n = Number.parseInt('42');\n"],
  ["another callee", original, "const n = Number.parseFloat('42');\n"],
  ["another qualifier", original, "const n = obj.parseInt('42', 10);\n"],
  ["extra expression", original, "const n = Number.parseInt('42', 10) + 1;\n"],
  ["formatting change", original, "const n = Number.parseInt('42',  10);\n"],
  ["removed comment", "const n = parseInt(/* keep */ '42', 10);\n", qualified],
  ["extra line", original, qualified + "run();\n"],
  ["unrelated edit", original + "const x = 1;\n", qualified + "const x = 2;\n"],
  ["wrong line", original + original, original + qualified],
  ["ambiguous calls", "parseInt('1') + parseInt('2');", "Number.parseInt('1') + parseInt('2');"],
  ["comment", "// " + original, "// " + qualified],
  ["string", "const s = `parseInt('42')`;", "const s = `Number.parseInt('42')`;"],
  ["qualified call", qualified, "const n = Number.Number.parseInt('42', 10);\n"],
  ["shadowed Number", "const Number = other;\n" + original, "const Number = other;\n" + qualified, 2],
  ["shadowed parseInt", "const parseInt = other;\n" + original, "const parseInt = other;\n" + qualified, 2],
  ["optional call", "parseInt?.('42');", "Number.parseInt?.('42');"],
  ["dynamic input", "parseInt(read());", "Number.parseInt(read());"],
  ["malformed source", "parseInt('42';", "Number.parseInt('42';"]
] as const) {
  test(`S7773 rejects a correctly hashed ${name}`, async () => {
    const { input, options } = recorded(before, after, line);
    const result = await createQualityVerifier(options)(input);
    failed(result, "UNEXPECTED_CHANGE");
    assert.equal(check(result, "patch-integrity").status, "passed");
    assert.equal(check(result, "expected-change").status, "failed");
    assert.equal(check(result, "automated-tests").status, "skipped");
  });
}

test("S7773 verification independently requires matching evidence, scope and source", async () => {
  const { input, options } = recorded(original, qualified);
  failed(await createQualityVerifier({ ...options, offlineFixtureEvidence: undefined })(input), "UNAUTHORISED_TASK");
  const evidence = { ...options.offlineFixtureEvidence, revision: "b".repeat(40) };
  failed(await createQualityVerifier({ ...options, offlineFixtureEvidence: evidence })(input), "UNAUTHORISED_TASK");
  const change = { ...input.change, changedFiles: [input.task.issue.filePath, "extra.ts"] };
  failed(await createQualityVerifier({ ...options, candidate: change })({ ...input, change }), "UNAUTHORISED_FILE");
  const workspace = { ...options.workspace, async read() { return Buffer.from(qualified); } };
  failed(await createQualityVerifier({ ...options, workspace })(input), "STALE_SOURCE");
});

test("a recognized nested S7773 edit is not a substitute for required candidate analysis", async () => {
  const before = "const hash = 'abc';\r\nconst n = (parseInt(/* hex */ hash[1], 16) & 3);\r\n";
  const after = "const hash = 'abc';\r\nconst n = (Number.parseInt(/* hex */ hash[1], 16) & 3);\r\n";
  const { input, options } = recorded(before, after, 2);
  const result = await createQualityVerifier({ ...options, requireSonar: true,
    tests: [file => file.text === before || file.text === after] })(input);
  assert.equal(check(result, "expected-change").status, "passed", JSON.stringify(result));
  assert.equal(check(result, "expected-change").details.line, 2);
  assert.equal(check(result, "typescript").status, "passed");
  assert.equal(check(result, "regression").status, "passed");
  assert.equal(check(result, "sonarqube").status, "skipped");
  assert.equal(check(result, "sonarqube").details.required, true);
  failed(result, "CHECK_UNAVAILABLE", true);
});
