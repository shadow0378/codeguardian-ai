import { dirname, join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import ts from "typescript";
import type { Sandbox } from "@future-agi/omega-core";
import type { Snapshot } from "./workspace.js";

export type TrustedTest = (snapshot: Snapshot, signal: AbortSignal) => boolean | undefined | Promise<boolean | undefined>;

/** Optional host capability, provisioned outside the task. The fixed Node entry
 * point must live in a trusted sandbox image, never in the repository. It reads
 * the snapshot from stdin and returns its hash only after running its tests. */
export function sandboxTest(sandbox: Pick<Sandbox, "run">, trustedEntry: string): TrustedTest {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*\.m?js$/.test(trustedEntry)) throw new Error("Expected a trusted test entry filename.");
  return async (file, signal) => {
    const result = await sandbox.run({ command: "node", args: [trustedEntry], stdin: JSON.stringify(file),
      signal, timeoutMs: 30_000, maxOutputBytes: 1024 });
    signal.throwIfAborted();
    if (result.timedOut || result.cancelled || result.stdout.trim() !== file.hash) return undefined;
    return result.exitCode === 0;
  };
}

export function validFormatting(base: Snapshot, candidate: Snapshot, line: number): boolean {
  const original = base.text.split("\n")[line - 1];
  const updated = candidate.text.split("\n")[line - 1];
  if (original.endsWith("\r") !== updated.endsWith("\r") || base.text.endsWith("\n") !== candidate.text.endsWith("\n")) return false;
  const trailing = (value: string) => value.slice(value.trimEnd().length);
  // Do not introduce trailing spaces or change Markdown hard breaks.
  return updated.replace(/\r$/, "") === updated.trimEnd() || trailing(updated) === trailing(original);
}

// Type-check data, never execute it. Compiler reads are limited to the supplied
// text and the installed TypeScript standard libraries, not tsconfig or imports
// from the checkout. Missing project dependencies produce diagnostics.
function diagnostics(text: string): string[] {
  const options: ts.CompilerOptions = {
    noEmit: true, strict: true, target: ts.ScriptTarget.ES2022, types: [], skipLibCheck: true
  };
  const lib = dirname(ts.getDefaultLibFilePath(options));
  const read = (name: string) => {
    if (name === "/input.ts") return text;
    if (!/^\/lib\.[a-z0-9.]+\.d\.ts$/i.test(name)) return undefined;
    return ts.sys.readFile(join(lib, name.slice(1)));
  };
  const host: ts.CompilerHost = {
    getSourceFile(name, version) {
      const source = read(name);
      return source === undefined ? undefined : ts.createSourceFile(name, source, version);
    },
    readFile: read, fileExists: name => read(name) !== undefined,
    getDefaultLibFileName: () => "/lib.es2022.d.ts", getCurrentDirectory: () => "/",
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n", writeFile() { throw new Error("No compiler writes permitted."); }
  };
  const program = ts.createProgram(["/input.ts"], options, host);
  return ts.getPreEmitDiagnostics(program).map(d => {
    const line = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
    return `TS${d.code}:L${line}`;
  });
}

export interface Comparison { baseline: string[]; candidate: string[] }

// Keep CPU-bound compilation off the event loop so an abort can stop it. This
// module intentionally has no runtime imports of local TS modules (Node 24).
if (!isMainThread && workerData?.kind === "quality-verifier-compile") {
  parentPort?.postMessage({ baseline: diagnostics(workerData.before), candidate: diagnostics(workerData.after) });
}

export function compilePair(before: Snapshot, after: Snapshot, signal: AbortSignal): Promise<Comparison> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: "quality-verifier-compile", before: before.text, after: after.text },
      execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 }
    });
    const stop = () => {
      void worker.terminate();
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      signal.removeEventListener("abort", stop);
      reject(new Error("Compiler exited without diagnostics."));
    });
  });
}

export async function testPair(tests: readonly TrustedTest[], base: Snapshot, candidate: Snapshot,
                               signal: AbortSignal): Promise<Comparison | undefined> {
  const results: Comparison = { baseline: [], candidate: [] };
  for (const [index, test] of tests.entries()) {
    for (const phase of ["baseline", "candidate"] as const) {
      signal.throwIfAborted();
      const passed = await test(phase === "baseline" ? base : candidate, signal);
      if (typeof passed !== "boolean") return undefined;
      if (!passed) results[phase].push(`test-${index + 1}`);
    }
  }
  return results;
}

export function regressions({ baseline, candidate }: Comparison): string[] {
  const remaining = new Map<string, number>();
  for (const key of baseline) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  return candidate.filter(key => {
    const count = remaining.get(key) ?? 0;
    if (!count) return true;
    remaining.set(key, count - 1);
    return false;
  });
}
