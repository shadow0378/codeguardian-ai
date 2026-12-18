import { readFile } from "node:fs/promises";
import { sample, withSample } from "../code-repair/tests/fixtures.js";
import { createQualityVerifier } from "./index.js";
import { handoff } from "./tests/fixtures.js";

await withSample(async ({ workspace, file }) => {
  const { input, options, patch } = await handoff(workspace);
  const tests = [...options.tests ?? [], (snapshot: { text: string }) => snapshot.text === "See the guide.\r\n"];
  const accepted = await createQualityVerifier({ ...options, tests })(input);
  const rejected = await createQualityVerifier({ ...options, tests,
    resolvePatch: () => patch.replace("+See the", "+Delete the") })(input);
  const originalUnchanged = await readFile(file, "utf8") === sample;
  console.log(patch);
  console.log(JSON.stringify({ candidate: input.change, accepted, rejected: rejected.outcome, originalUnchanged }, null, 2));
  if (accepted.outcome.status !== "succeeded" || rejected.outcome.status !== "failed" ||
      rejected.outcome.error.code !== "INVALID_PATCH" || !originalUnchanged) process.exitCode = 1;
});
