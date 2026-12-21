import { createHash } from "node:crypto";
import { relative, sep } from "node:path";

// This runs in the test coordinator, not in the individual test process.
// Console output (including TAP/JSON lookalikes) is never a test event.
export default async function* report(events) {
  const tests = [];
  let summary;
  for await (const { type, data } of events) {
    if (type === "test:summary" && !data.file) summary = data;
    if (type !== "test:pass" && type !== "test:fail") continue;
    if (tests.length >= 100 || data.nesting !== 0 || data.details.type !== "test") throw new Error("Unexpected test.");
    const file = relative(process.cwd(), data.file).split(sep).join("/");
    const id = createHash("sha256").update(`${file}:${data.name}`).digest("hex");
    const status = data.skip !== undefined || data.todo !== undefined ? "skipped" : type === "test:pass" ? "passed" : "failed";
    tests.push({ id, status });
  }
  if (!summary || summary.counts.tests !== tests.length || summary.counts.cancelled ||
      summary.success !== !tests.some(test => test.status === "failed")) throw new Error("Incomplete test run.");
  yield JSON.stringify(tests);
}
