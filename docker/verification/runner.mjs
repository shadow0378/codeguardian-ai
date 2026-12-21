import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const env = { PATH: "/usr/local/bin:/usr/bin:/bin", TZ: "UTC", LANG: "C.UTF-8", HOME: "/tmp", TMPDIR: "/tmp" };

function run(args) {
  const result = spawnSync("/usr/local/bin/node", args, {
    cwd: "/project", env, shell: false, encoding: "utf8", timeout: 12_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024
  });
  if (result.error?.code === "ETIMEDOUT") process.exit(124);
  if (result.error || result.signal || result.stderr || result.status === null) throw new Error("Tool unavailable.");
  return { exitCode: result.status, output: result.stdout };
}

function compile() {
  const { exitCode, output } = run(["/project/node_modules/typescript/bin/tsc", "--noEmit", "--pretty", "false"]);
  const occurrences = new Map();
  const diagnostics = output.trim().split(/\r?\n(?=\S)/).filter(Boolean).map(line => {
    if (!/^(?:src\/[^\n]*\(\d+,\d+\): )?error TS\d+: /.test(line)) throw new Error("Unknown diagnostic.");
    const index = occurrences.get(line) ?? 0;
    occurrences.set(line, index + 1);
    return digest(JSON.stringify([line, index]));
  });
  if (diagnostics.length > 256) throw new Error("Diagnostic limit.");
  return { exitCode, diagnostics };
}

try {
  const bytes = Buffer.from(process.argv[2], "base64");
  if (!bytes.length || bytes.length > 1024 || process.getuid() !== 10001) throw new Error("Invalid fixture.");
  writeFileSync("/project/input/number.ts", bytes, { flag: "wx", mode: 0o400 });
  const hash = digest(readFileSync("/project/src/number.ts"));
  const compilation = compile();
  const { exitCode, output } = run(["--import", "tsx", "--test", "--test-concurrency=2",
    "--test-reporter=./reporter.mjs", "src/**/*.test.ts"]);
  const regression = { exitCode, tests: JSON.parse(output) };
  if (hash !== digest(readFileSync("/project/src/number.ts"))) throw new Error("Changed source.");
  process.stdout.write(JSON.stringify({ hash, compilation, regression }));
  process.exitCode = compilation.exitCode || exitCode ? 1 : 0;
} catch {
  // Raw compiler/test errors, signals and partial results never leave the container.
  process.exitCode = 125;
}
