import { agentStep, defineWorkflow, inputStep, outputStep, toolStep, workflowEdge } from "@future-agi/omega-core";
import { tool } from "@future-agi/omega-sdk";
import { parseScoutPlan } from "../agents/scout.mjs";

export const PLAN_WORKFLOW_ID = "nightshift-plan";

/** Checks Scout's answer against the candidates it was shown (deterministic, replayable). */
export const parsePlanTool = tool({
  name: "parse_plan",
  description: "Validate Scout's plan against the candidates.",
  annotations: { readOnly: true, idempotent: true },
  inputSchema: {
    type: "object",
    properties: { answer: { type: "string" }, candidates: { type: "array" }, limit: { type: "integer" } },
    required: ["answer", "candidates", "limit"]
  },
  execute: ({ answer, candidates, limit }) => parseScoutPlan(answer, candidates, limit)
});

/**
 * One plan round: Scout reads the candidates and the team's history and picks tonight's items.
 * input -> scout (agent) -> parse_plan (tool) -> final
 */
export function planWorkflow(scout) {
  return defineWorkflow({
    id: PLAN_WORKFLOW_ID,
    name: "Night shift plan",
    steps: [
      inputStep("input"),
      agentStep("scout", scout, { input: "{{input.prompt}}" }),
      toolStep("parse_plan", parsePlanTool, {
        arguments: { answer: "{{nodes.scout.content}}", candidates: "{{input.candidates}}", limit: "{{input.limit}}" }
      }),
      outputStep("final", { inputFrom: "nodes.parse_plan.content" })
    ],
    edges: [workflowEdge("input", "scout"), workflowEdge("scout", "parse_plan"), workflowEdge("parse_plan", "final")]
  }).workflow;
}
