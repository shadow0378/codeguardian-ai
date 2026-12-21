import type { SourceAttempt } from "../binding.js";

export const inventory = ["README.md", "src/a.ts", "src/z.txt"] as const;
export const baselineDigest = "51b13b9838c1ef00f2406e3136d385c9c22763ea10aef4ba65f3260b1d506ea6";
export const candidateDigest = "90d3d43f493900f9254d2a6b0346b25ef9a50b97654c520c55792ead68faa50c";
export const attempt: SourceAttempt = {
  repository: "offline/example", baseCommit: "1".repeat(40), workflowRunId: "vector-1",
  taskId: "10000000-0000-8000-8000-000000000001", retryCount: 0, filePath: "src/a.ts",
  patchRef: "patch:sha256:1f03e1d7cd100952fad2f1f04a925f9a5cd7f2d4e857d0d9b73cbf881fa6ccd1",
  policyDigest: "55d80efb9aa9ca69cf9598bdc96918f633041341b573845be0c20b5903f17928"
};

export function tree(x = 1) {
  const texts = ["Caf\u00e9\r\n", `export const x = ${x};\n`, "end"];
  return inventory.map((path, index) => ({ path, bytes: Buffer.from(texts[index]) }));
}
