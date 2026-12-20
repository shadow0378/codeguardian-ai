import { randomBytes, randomUUID } from "node:crypto";
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, tool, validateAgentWorkflow, workflowLoopEdge,
  type AgentWorkflow, type AgentWorkflowRunInput } from "@future-agi/omega-core";
import { executeStage } from "./stages.js";
import { agents, log, type RunState, type Stage, type Target, type WorkflowOptions } from "./types.js";
import { load, save, statusOf, withRun, writeViews } from "./store.js";
import { deliver } from "./reporting.js";
import { checkArtifacts } from "./artifacts.js";
import { checkIsolation } from "./revision.js";

const nodes = Object.keys(agents) as Stage[];
const maxPasses = 300;
const graph: AgentWorkflow = {
  id: "codeguardian-night-shift", version: "1", name: "CodeGuardian Night Shift",
  entryNodeIds: ["scan"], outputNodeId: "report",
  nodes: nodes.map(id => ({ id, kind: "tool", label: agents[id], config: { tool: id } })),
  edges: [
    { id: "scan-plan", source: "scan", target: "plan" },
    { id: "plan-repair", source: "plan", target: "repair" },
    { id: "repair-verify", source: "repair", target: "verify" },
    workflowLoopEdge("verify", "repair", { until: { path: "output.content.done", equals: true }, maxPasses }),
    { id: "finish", source: "verify", target: "report", kind: "fallback" }
  ]
};

function initialize(target: Target, options: WorkflowOptions, workflowRunId: string): RunState {
  const { branch, repository, baseCommit } = target;
  if (typeof repository !== "string" || typeof branch !== "string" || typeof baseCommit !== "string" ||
      !/^[\w.-]+(?:\/[\w.-]+)?$/.test(repository) || repository.length > 256 ||
      !/^[\w./-]{1,256}$/.test(branch) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit)) {
    throw new Error("Expected a repository, branch and full Git SHA.");
  }
  const startedAt = new Date().toISOString();
  const run = { workflowId: graph.id, workflowRunId, traceId: randomBytes(16).toString("hex"), repository, baseCommit, startedAt };
  return {
    version: 1, mode: options.mode, branch, stage: "scan", cursor: 0, status: "running",
    delivery: options.deliverEmail || options.email ? "pending" : "disabled", logs: [], artifacts: [], exclusions: [],
    checkpoint: { id: randomUUID(), createdAt: startedAt, phase: "after_superstep", run,
      nextStep: { agent: agents.scan }, issues: [], tasks: [], repairs: [], verifications: [], events: [] }
  };
}

function markNext(state: RunState) {
  const { stage, checkpoint } = state;
  if (stage === "done") checkpoint.nextStep = null;
  else if (stage === "repair" || stage === "verify") {
    const { taskId, retryCount } = checkpoint.tasks[state.cursor];
    checkpoint.nextStep = { agent: agents[stage], taskId, retryCount };
  } else checkpoint.nextStep = { agent: agents[stage] };
}

async function drive(state: RunState, options: WorkflowOptions, dir: string) {
  const { run } = state.checkpoint;
  const tools = new ToolRegistry();
  let persistenceFailure: unknown;
  async function commit() {
    try {
      await save(dir, state);
    } catch (cause) {
      // Omega wraps a thrown tool exception. Keep storage failures distinct from domain failures.
      persistenceFailure = cause;
      throw cause;
    }
  }
  for (const stage of nodes) {
    tools.register(tool({
      name: stage, description: agents[stage],
      async execute() {
        if (state.receipt) {
          if (state.receipt.stage !== stage) throw new Error("Checkpoint step mismatch.");
          return { done: state.receipt.done };
        }
        // A failed repair (or an empty plan) traverses the graph without calling a verifier.
        if (stage === "report" && state.stage !== "report") {
          // The cumulative Omega loop budget is also a hard upper bound across restarts.
          state.status = "partial";
          state.stage = "report";
          log(state, "queue.limit");
          markNext(state);
        }
        if (stage === state.stage) {
          const step = state.checkpoint.nextStep;
          log(state, "stage.started", { stage, ...(step && "taskId" in step && {
            taskId: step.taskId, retryCount: step.retryCount
          }) });
          await commit();
          await executeStage(state, options, dir, stage);
        }
        markNext(state);
        const done = state.stage === "report" || state.stage === "done";
        state.receipt = { stage, done };
        await commit();
        return { done };
      }
    }));
  }
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }), maxConcurrency: 1, maxSupersteps: maxPasses * 2 + 4,
    // The domain receipt and the original patch must be durable together. No second, independent tool journal.
    journal: false, durability: "sync",
    async onCheckpoint(checkpoint, context) {
      if (checkpoint.phase === "failed") return; // retain the last recoverable boundary
      const completed = state.receipt?.stage;
      state.omega = checkpoint;
      delete state.receipt;
      if (state.stage !== "done") {
        state.checkpoint.id = checkpoint.id;
        state.checkpoint.createdAt = checkpoint.createdAt;
      }
      log(state, "omega.checkpoint", { stage: completed, omegaRunId: context.workflowRunId });
      await save(dir, state);
      if (completed) await options.onCheckpoint?.(completed, run.workflowRunId);
    }
  });
  const input: AgentWorkflowRunInput = {
    input: { workflowRunId: run.workflowRunId }, sessionId: run.workflowRunId,
    traceParent: { traceId: run.traceId, spanId: randomBytes(8).toString("hex"), sampled: true }
  };
  const result = state.omega
    ? await runner.resume(graph, input, { checkpoint: state.omega })
    : await runner.run(graph, input);
  if (persistenceFailure) throw persistenceFailure;
  if (result.status !== "succeeded" || !state.channels) throw new Error("Omega execution interrupted; inspect the saved run.");
}

async function execute(options: WorkflowOptions, id: string, target?: Target) {
  if (options.email && options.deliverEmail) throw new Error("Select only one email delivery capability.");
  const timeout = options.stageTimeoutMs ?? 60_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60_000) throw new Error("Invalid stage timeout.");
  if ((options.mode !== "offline" && options.mode !== "live") || (options.mode === "offline") !== !!options.transport) {
    throw new Error("Invalid workflow mode or transport.");
  }
  if (options.revisionHost) {
    if (options.mode !== "offline" || options.authorize) throw new Error("Select one offline repair authority.");
    const host = options.revisionHost;
    options = { ...options, revisionHost: { ...host, policy: structuredClone(host.policy), tests: [...host.tests] } };
    await checkIsolation(options.root, host.objectRoot);
  }
  if (validateAgentWorkflow(graph).some(item => item.severity === "error")) throw new Error("Invalid workflow graph.");
  const initial = target && initialize(target, options, id);
  return withRun(options.root, id, !!initial, async dir => {
    const state = initial ?? await load(dir, id);
    if (state.mode !== options.mode || state.checkpoint.run.workflowId !== graph.id) throw new Error("Run identity mismatch.");
    if (!initial) await checkArtifacts(dir, state);
    if (state.endedAt) {
      // A process may have exited between publishing the final checkpoint and its dashboard/log views.
      await writeViews(dir, state);
      return statusOf(state);
    }
    if (!options.revisionHost && state.scanBindings && (state.stage === "repair" || state.stage === "verify")) {
      throw new Error("Fresh revision host authorization required to resume this attempt.");
    }
    log(state, initial ? "workflow.started" : "workflow.resumed");
    await save(dir, state);
    if (state.stage !== "done" || state.receipt) await drive(state, options, dir);
    await deliver(dir, state, options);
    state.endedAt = new Date().toISOString();
    log(state, "workflow.completed", { status: state.status,
      durationMs: Date.parse(state.endedAt) - Date.parse(state.checkpoint.run.startedAt) });
    await save(dir, state);
    return statusOf(state);
  });
}

export function startWorkflow(target: Target, options: WorkflowOptions, id: string = randomUUID()) {
  return execute(options, id, target);
}

export function resumeWorkflow(id: string, options: WorkflowOptions) {
  return execute(options, id);
}
