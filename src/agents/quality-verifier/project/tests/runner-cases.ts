import { after, suite, test } from "node:test";

// One synthetic file envelope per reviewed entry. Labels only: never import a listed path.
const entries: string[] = JSON.parse(process.env.FIXTURE_ENTRIES!);
const scenario = process.env.FIXTURE_SCENARIO;
for (const [index, path] of entries.entries()) {
  if (scenario === "missing-entry" && index === entries.length - 1) break;
  suite(path, () => {
    if (index !== 0) {
      test("sample", () => {});
      return;
    }
    if (scenario === "file-hook") after(() => { throw new Error("private fixture hook"); });
    suite("group", () => {
      suite("nested", () => {
        if (scenario === "hook") after(() => { throw new Error("private suite hook"); });
        test("parent", async t => {
          await t.test("leaf", () => {});
          const options = { skip: scenario === "skip", todo: scenario === "todo",
            signal: scenario === "cancel-test" ? AbortSignal.abort() : undefined };
          await t.test("leaf", options, () => {
            if (scenario === "fail") throw new Error("private fixture failure");
          });
        });
      });
    });
  });
}
