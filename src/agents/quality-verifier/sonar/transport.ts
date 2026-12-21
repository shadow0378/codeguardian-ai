import { isDeepStrictEqual } from "node:util";
import { fields, identifier, inventory } from "./binding.js";
import type { MockAnalysis } from "./evidence.js";
import type { MockCommand, MockReply } from "./lifecycle.js";
import type { MockMainSnapshot, MockScannerReply } from "./main-context.js";

// Normalized evidence requirements, NOT a Cloud wire schema. No URLs or raw service payloads.
type Destination = MockAnalysis["destination"];
type Command<A extends MockCommand["action"]> = Extract<MockCommand, { action: A }>;
type Unavailable = { readonly status: "unsupported" | "unavailable" };
type Head = { readonly status: "ready"; readonly operationDigest: string; readonly destination: Destination;
  readonly analysisId: string | null };
type Task = { readonly destination: Destination; readonly reply: Extract<MockReply, { taskId: string }> & {
  readonly status: "pending" | "processing" | "completed" | "failed" | "cancelled" } };
type Analysis = Omit<MockAnalysis, "otherFindings">;
export interface Capture<A = Analysis> {
  readonly status: "synthetic-capture/v1";
  readonly operationDigest: string;
  readonly snapshot: MockMainSnapshot;
  readonly analysis: A;
  readonly pageCount: number;
  readonly pages: readonly { readonly index: number; readonly analysisId: string; readonly findings: readonly string[] }[];
}

export interface EvidenceTransport<A = Analysis> {
  // Unsupported unless the host can attribute the whole export, main history and complete evidence.
  head(command: Command<"submit">, destination: Destination, signal: AbortSignal): Promise<Head | Unavailable>;
  poll(command: Command<"poll">, destination: Destination, signal: AbortSignal): Promise<Task | Unavailable>;
  capture(command: Command<"retrieve">, destination: Destination, signal: AbortSignal): Promise<Capture<A> | Unavailable>;
}

export async function checkHead(transport: Pick<EvidenceTransport, "head">, command: Command<"submit">,
                                destination: Destination, signal: AbortSignal) {
  const head = await transport.head(command, destination, signal);
  if (head.status !== "ready" || !fields(head, "status", "operationDigest", "destination", "analysisId") ||
      head.operationDigest !== command.operationDigest || !isDeepStrictEqual(head.destination, destination) ||
      !(head.analysisId === null || identifier(head.analysisId))) return undefined;
  return head.analysisId;
}

export function collect(capture: Capture<Pick<MockAnalysis, "otherFindingCount">>, id: string) {
  const { pageCount, pages, analysis } = capture;
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 10_000 || !Array.isArray(pages) ||
      pages.length !== pageCount || !analysis || "otherFindings" in analysis ||
      !fields(analysis, ...Object.keys(analysis))) return; // Don't spread away hidden extensions or getters.
  const all: string[] = [];
  for (let i = 0; i < pageCount; i++) {
    const page = pages[i];
    if (!fields(page, "index", "analysisId", "findings") || page.index !== i + 1 || page.analysisId !== id ||
        !Array.isArray(page.findings) || all.length + page.findings.length > 10_000 ||
        (pageCount > 1 && !page.findings.length) || !inventory(page.findings)) return;
    all.push(...page.findings);
  }
  if (all.length === analysis.otherFindingCount) return all; // C2B also checks uniqueness across pages.
}

export async function readEvidence(transport: EvidenceTransport, command: Command<"poll" | "retrieve">,
                                   destination: Destination, previous: string | null, signal: AbortSignal): Promise<MockScannerReply> {
  const { operationDigest } = command;
  const unavailable = { operationDigest, status: "unavailable" } as const;
  if (command.action === "poll") {
    const task = await transport.poll(command, destination, signal);
    if (!("reply" in task) || !fields(task, "destination", "reply") || !isDeepStrictEqual(task.destination, destination) ||
        !("taskId" in task.reply)) return unavailable;
    return task.reply;
  }
  const capture = await transport.capture(command, destination, signal);
  if (capture.status !== "synthetic-capture/v1" || !fields(capture, "status", "operationDigest", "snapshot", "analysis", "pageCount", "pages") ||
      capture.operationDigest !== operationDigest || capture.snapshot.previousAnalysisId !== previous) return unavailable;
  const otherFindings = collect(capture, command.analysisId);
  if (!otherFindings) return unavailable;
  return { operationDigest, status: "evidence", snapshot: capture.snapshot, analysis: { ...capture.analysis, otherFindings } };
}
