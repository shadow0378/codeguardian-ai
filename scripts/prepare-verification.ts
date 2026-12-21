import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256 } from "../src/agents/code-repair/workspace.js";

// This preparation step never invokes Docker or npm. Stage from a reviewed
// trusted checkout only, not from either revision presented for verification.
const manifests = ["package.json", "package-lock.json"];
const inputs = [...manifests, "tsconfig.json", "docker/verification/Dockerfile",
  "docker/verification/number.test.ts", "docker/verification/reporter.mjs", "docker/verification/runner.mjs"];

export async function verificationContext(stage = false) {
  const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
  const files = await Promise.all(inputs.map(async name => {
    const path = join(root, name);
    const entry = await lstat(path);
    if (!entry.isFile() || entry.nlink !== 1 || await realpath(path) !== path || entry.size > 256 * 1024) {
      throw new Error("Unsafe verification build input.");
    }
    const text = new TextDecoder("utf8", { fatal: true }).decode(await readFile(path)).replaceAll("\r\n", "\n");
    return { name: basename(path), text, digest: sha256(text) };
  }));
  const hashes = files.map(({ name, digest }) => [name, digest]);
  const review = { dependencyDigest: sha256(JSON.stringify(hashes.slice(0, manifests.length))),
    definitionsDigest: sha256(JSON.stringify(hashes)) };
  if (!stage) return review;
  const context = await mkdtemp(join(tmpdir(), "codeguardian-build-"));
  try {
    for (const { name, text } of files) await writeFile(join(context, name), text, { flag: "wx", mode: 0o600 });
    return { ...review, context };
  } catch (error) {
    await rm(context, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3 || !["--review", "--stage"].includes(process.argv[2])) {
    throw new Error("Expected --review or --stage.");
  }
  console.log(JSON.stringify(await verificationContext(process.argv[2] === "--stage")));
}
