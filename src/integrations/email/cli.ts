import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { pathToFileURL } from "node:url";
import { createMorningReportGenerator, type ReportChannels } from "../../agents/morning-report/index.js";
import { createDelivery, type Dependencies } from "./delivery.js";
import { composeDigest } from "./digest.js";
import { defaultRoot, readDeliveryStatus } from "./records.js";
import { verifySmtp } from "./transport.js";

// Only preview and the deliberately separate test-send mode load offline fixtures.
async function sample(workflowRunId: string) {
  const { offlineCheckpoint } = await import("../../agents/morning-report/tests/fixtures.js");
  const { branch } = await import("../sonarqube/fixtures/analysis.js");
  const fixture = await offlineCheckpoint();
  const checkpoint = { ...fixture, run: { ...fixture.run, workflowRunId },
    events: fixture.events.map(event => ({ ...event, workflowRunId })) };
  let channels!: ReportChannels;
  await createMorningReportGenerator({ onReport(value) { channels = value; } })(checkpoint);
  return { channels, checkpoint, branch };
}

export async function runCommand([command, ...args]: string[], dependencies: Dependencies = {}) {
  const { root = defaultRoot, env = process.env, connect } = dependencies;
  if (command === "preview" && !args.length) {
    const { html } = composeDigest(await sample("offline-preview"), env.DASHBOARD_URL);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const path = resolve(root, "preview.html");
    await writeFile(path, html, { mode: 0o600 });
    return { status: "preview", path };
  }
  if (command === "verify" && !args.length) return verifySmtp(env, connect);
  if (command === "status") {
    const test = args[0] === "--test";
    if (test) args.shift();
    if (args.length === 2 && args[0] === "--run-id" && args[1].trim()) {
      return readDeliveryStatus(args[1], test ? "test" : "digest", root);
    }
  }
  if (command === "test") {
    if (args.length !== 3 || args[0] !== "--confirm-send" || args[1] !== "--run-id" || !/^[\w.-]{1,100}$/.test(args[2])) {
      return { status: "not_authorized", code: "REQUIRE_CONFIRM_SEND_AND_RUN_ID" };
    }
    const deliver = createDelivery(dependencies, "test");
    return deliver({ ...await sample(args[2]), authorized: true });
  }
  return { status: "invalid", code: "INVALID_ARGUMENTS" };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv[2] !== "status") {
      try { loadEnvFile(); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const result = await runCommand(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (process.argv[2] !== "status" && !["preview", "verified", "accepted"].includes(result.status)) process.exitCode = 1;
  } catch {
    console.error("Email command failed. Check local configuration and storage permissions.");
    process.exitCode = 1;
  }
}
