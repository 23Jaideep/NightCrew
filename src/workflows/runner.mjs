import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry
} from "@future-agi/omega-core";
import { join } from "node:path";
import { CheckpointStore } from "../checkpoint-store.mjs";

/** Events too chatty for the step log. */
const QUIET_EVENTS = new Set(["workflow.model.stream"]);

function eventDetails(key, event) {
  const details = { key, run: event.workflowRunId };
  if (event.nodeId) details.node = event.nodeId;
  if (event.superstep !== undefined) details.superstep = event.superstep;
  if (event.attempt !== undefined) details.attempt = event.attempt;
  if (event.error) details.error = event.error;
  if (event.step) {
    details.status = event.step.status;
    if (event.step.toolResult) details.ok = event.step.toolResult.ok;
  }
  if (event.checkpoint) {
    details.phase = event.checkpoint.phase;
    details.next = event.checkpoint.nextNodeIds;
  }
  return details;
}

/**
 * Runs Omega workflows for one night with crash-safe persistence:
 * - every checkpoint is saved (atomically) under `checkpoints/<key>.json` before the next superstep starts;
 * - every tool call goes through Omega's file tool journal, so a resumed run replays finished tool steps;
 * - every workflow event is written to the night's step log.
 * `runOrResume(key, ...)` continues from the saved checkpoint of `key` when there is one.
 */
export class NightRunner {
  constructor({ nightDir, model, log }) {
    this.checkpoints = new CheckpointStore(join(nightDir, "checkpoints"));
    this.journal = new FileOmegaDurableTaskJournalStore(join(nightDir, "tool-journal.jsonl"));
    this.model = model;
    this.log = log;
  }

  #runner(key, { tools, agents }) {
    const registry = new ToolRegistry();
    for (const definition of tools) registry.register(definition);
    const runtime = new OmegaRuntime({ tools: registry, providers: new ProviderRegistry().register(this.model) });
    return new AgentWorkflowRunner({
      runtime,
      agents: agents.map((entry) => entry.spec),
      journal: { store: this.journal, runId: key },
      onCheckpoint: (checkpoint, context) => {
        this.checkpoints.save(key, { checkpoint, workflowId: context.workflowId, workflowRunId: context.workflowRunId });
      },
      onEvent: (event) => {
        if (!QUIET_EVENTS.has(event.kind)) this.log.write(event.kind, eventDetails(key, event));
      }
    });
  }

  /**
   * Runs `workflow` under `key`, or resumes it from its saved checkpoint. A checkpoint that says the
   * run already finished is not run again: its node outputs are returned as the run's output.
   * `drain` asks the run to stop cleanly after the current step (status `waiting`, resumable).
   */
  async runOrResume(key, { workflow, input, tools, agents, drain }) {
    const saved = this.checkpoints.load(key);
    if (saved?.checkpoint.phase === "finished") {
      this.log.write("workflow.recovered_finished", { key, run: saved.workflowRunId });
      return { status: "succeeded", output: saved.checkpoint.state.nodes, steps: [], recovered: true };
    }
    const runner = this.#runner(key, { tools, agents });
    const runInput = { input: saved ? saved.checkpoint.state.input : input, ...(drain ? { drain } : {}) };
    if (!saved) return runner.run(workflow, runInput);

    this.log.write("workflow.resuming", {
      key,
      fromRun: saved.workflowRunId,
      phase: saved.checkpoint.phase,
      superstep: saved.checkpoint.superstep,
      completed: saved.checkpoint.completedNodeIds,
      next: saved.checkpoint.nextNodeIds
    });
    return runner.resume(workflow, runInput, { checkpoint: saved.checkpoint, runId: saved.workflowRunId });
  }
}

/** The error of the first failed step of a run, for the ledger. */
export function firstStepError(output) {
  const failed = output.steps?.find((step) => step.status === "failed");
  if (!failed) return output.statusReason ?? `workflow ${output.status}`;
  return `${failed.nodeId}: ${failed.error ?? "failed"}`;
}
