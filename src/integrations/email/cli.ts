import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { pathToFileURL } from "node:url";
import { createMorningReportGenerator, type ReportChannels } from "../../agents/morning-report/index.js";
import { directoryExists } from "../../server/readers/files.js";
import { validateConfig } from "./config.js";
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

// Replace preview files rather than following a pre-existing link into workflow or claim storage.
async function publishPreview(path: string, content: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, content, { flag: "wx", mode: 0o600 });
  try {
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

type CommandDependencies = Dependencies & { runsRoot?: string; approvedRecipient?: string };

export async function runCommand([command, ...args]: string[], dependencies: CommandDependencies = {}) {
  const { root = defaultRoot, env = process.env, connect } = dependencies;
  if (command === "validate" && !args.length) return validateConfig(env);
  if (command === "preview" && (!args.length || (args.length === 2 && args[0] === "--run-id"))) {
    const id = args[1];
    let preview;
    if (id === undefined) {
      preview = { mode: "fixture", draft: composeDigest(await sample("offline-preview"), env.DASHBOARD_URL) };
    } else {
      const { persistedPreview } = await import("./persisted.js");
      try {
        preview = await persistedPreview(id, dependencies.runsRoot);
      } catch {
        return { status: "invalid", code: "INVALID_REPORT", message: "Check the run ID and trusted checkpoint for a complete, consistent report." };
      }
    }
    const label = preview.mode === "fixture" ? "Preview only: offline synthetic fixture"
      : preview.mode === "offline" ? "Preview only: saved offline / synthetic workflow" : "Preview only: saved live workflow";
    const name = id === undefined ? "preview" : `preview-${id}`;
    const path = resolve(root, `${name}.html`);
    const textPath = resolve(root, `${name}.txt`);
    if (!await directoryExists(resolve(root))) await mkdir(root, { recursive: true, mode: 0o700 });
    const { html, text } = preview.draft;
    await publishPreview(path, html.replace(/<body[^>]*>/, `$&<p><strong>${label}</strong></p>`));
    await publishPreview(textPath, `${label}\n\n${text}`);
    return { status: "preview", path, textPath, ...("previewId" in preview && { previewId: preview.previewId }) };
  }
  if (command === "send-report") {
    if (args.length !== 4 || args[0] !== "--run-id" || args[2] !== "--confirm-send" || !/^[a-f0-9]{64}$/.test(args[3])) {
      return { status: "not_authorized", code: "REQUIRE_RUN_ID_AND_PREVIEW_CONFIRMATION" };
    }
    const { sendFinalizedReport } = await import("./persisted.js");
    return sendFinalizedReport(args[1], args[3], dependencies);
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
    const command = process.argv[2];
    // Approval must come from the operator process, never from the SMTP settings file.
    const approvedRecipient = command === "send-report" ? process.env.EMAIL_APPROVED_RECIPIENT : undefined;
    if (command !== "status" && !(command === "preview" && process.argv.length > 3)) {
      try { loadEnvFile(); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const result = await runCommand(process.argv.slice(2), { approvedRecipient });
    console.log(JSON.stringify(result));
    if (process.argv[2] !== "status" && !["preview", "valid", "verified", "accepted"].includes(result.status)) process.exitCode = 1;
  } catch {
    console.error("Email command failed. Check local configuration and storage permissions.");
    process.exitCode = 1;
  }
}
