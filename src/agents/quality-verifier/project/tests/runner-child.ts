import { createHash } from "node:crypto";
import { Socket } from "node:net";
import { run } from "node:test";
import { fileURLToPath } from "node:url";

// Native Node 24 entry point. No tsx loader, package scripts, staged files or subprocesses.
const scenario = process.env.FIXTURE_SCENARIO;
const operation = process.argv[2];
const channel = new Socket({ fd: 3, readable: false, writable: true });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function compile() {
  const { default: ts } = await import("typescript");
  const options = { noEmit: true, strict: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  const name = "fixture.ts";
  const text = scenario === "compiler-error" ? "const value: number = 'bad';" : "const value: number = 42;";
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (path, version, ...rest) => path === name ? ts.createSourceFile(name, text, version) : read(path, version, ...rest);
  const program = ts.createProgram([name], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (!program.getSourceFile(name) || diagnostics.length > 256) throw new Error();
  const occurrences = new Map<string, number>();
  const fingerprints = diagnostics.map(issue => {
    if (issue.file?.fileName !== name || issue.category !== ts.DiagnosticCategory.Error) throw new Error();
    const key = JSON.stringify([name, issue.start, issue.length, issue.code, ts.flattenDiagnosticMessageText(issue.messageText, "\n")]);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    return digest(JSON.stringify([key, occurrence]));
  });
  return { exitCode: fingerprints.length ? 1 : 0, data: fingerprints };
}

async function regress() {
  const file = fileURLToPath(new URL("./runner-cases.ts", import.meta.url));
  const events: unknown[][] = [];
  let exitCode: number | undefined;
  // Ordered reporting events, not test:complete (execution order), TAP, stdout or diagnostics.
  for await (const { type, data } of run({ files: [file], isolation: "none", concurrency: 2 })) {
    if (exitCode !== undefined || events.length > 21_000) throw new Error();
    if (type === "test:summary") {
      if (data.file !== undefined || typeof data.success !== "boolean") throw new Error();
      exitCode = data.success ? 0 : 1;
      events.push(["summary", data.counts]);
    } else if (type === "test:start" || type === "test:pass" || type === "test:fail") {
      if (data.file !== file || typeof data.name !== "string" || data.name.length > 256) throw new Error();
      const row = [data.testId, data.nesting, data.name];
      if (type === "test:start") events.push(["start", ...row]);
      else {
        const failure = data.details.error?.failureType;
        if ((type === "test:fail") !== !!failure || (data.skip !== undefined && data.todo !== undefined)) throw new Error();
        const status = data.skip !== undefined ? "skipped" : data.todo !== undefined ? "todo" :
          type === "test:pass" ? "passed" : ["cancelledByParent", "testAborted", "testTimeoutFailure"].includes(failure) ? "cancelled" : "failed";
        events.push(["end", ...row, data.details.type, status]);
      }
    }
  }
  if (exitCode === undefined) throw new Error();
  return { exitCode, data: events };
}

async function main() {
  if (scenario === "hang") {
    setInterval(() => {}, 1000);
    return;
  }
  if (scenario === "exit") process.exit(17);
  if (scenario === "missing") {
    console.log('{"complete":true,"passed":999}');
    channel.end();
    return;
  }
  if (scenario === "oversize") return channel.end("x".repeat(64 * 1024));
  if (scenario === "noisy") return process.stdout.write("x".repeat(128 * 1024), () => channel.end());
  if (scenario === "malformed") return channel.end("{}\n");
  if (scenario === "partial") return channel.end('{"complete":');
  if (scenario === "runner-error") throw new Error();
  const result = operation === "compilation" ? await compile() : await regress();
  const binding = scenario === "wrong-identity" ? digest("different execution") : process.env.FIXTURE_BINDING;
  const line = JSON.stringify({ binding, ...result, complete: true }) + "\n";
  process.exitCode = scenario === "contradiction" ? 17 : result.exitCode;
  channel.end(scenario === "duplicate" ? line + line : line);
}

main().catch(() => {
  process.exitCode = 125;
  channel.destroy();
});
