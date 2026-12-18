import { createCodeRepairAgent } from "./index.js";
import { withSample } from "./tests/fixtures.js";

await withSample(async ({ input, workspace }) => {
  const repair = createCodeRepairAgent({ workspace, dryRun: process.argv.includes("--dry-run") });
  const result = await repair(input);
  console.log(JSON.stringify({ input, result }, null, 2));
  if (result.outcome.status === "succeeded") {
    console.log(repair.resolvePatch(result.outcome.change.patchRef));
  } else {
    process.exitCode = 1;
  }
});
