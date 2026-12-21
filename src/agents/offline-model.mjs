import { functionModel } from "@future-agi/omega-core/testing";
import { readDataBlock } from "../json-text.mjs";
import { defaultBrief } from "../planner.mjs";

export const OFFLINE_MODEL_ID = "offline";

function textOf(message) {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) return message.content.map((part) => part.text ?? "").join("");
  return "";
}

function scoutAnswer(data) {
  const candidates = data?.candidates ?? [];
  const items = candidates.slice(0, data?.limit ?? candidates.length).map((candidate) => ({ id: candidate.id, brief: defaultBrief(candidate) }));
  return { items, skipped: [] };
}

function gatekeeperAnswer(data) {
  const fix = data?.fix ?? {};
  const verification = data?.verification;
  if (fix.status === "succeeded" && verification?.passed) {
    return { verdict: "approve", reason: "Every check passed and the diff stays in scope.", findings: [] };
  }
  return { verdict: "retry", reason: "A check failed.", findings: [] };
}

/**
 * A keyless, deterministic stand-in for a real model, for the offline demo and tests: Scout plans
 * every candidate with the default brief, and Gatekeeper approves exactly when every check passed.
 * It reads the role from the agent's instructions and the facts from the prompt's data block.
 */
export function createOfflineModel() {
  return functionModel({
    id: OFFLINE_MODEL_ID,
    billing: "free",
    respond: (request) => {
      const system = request.messages.filter((message) => message.role === "system").map(textOf).join("\n");
      const user = textOf(request.messages.findLast((message) => message.role === "user"));
      const data = readDataBlock(user);
      if (system.includes("ROLE: SCOUT")) return JSON.stringify(scoutAnswer(data));
      if (system.includes("ROLE: GATEKEEPER")) return JSON.stringify(gatekeeperAnswer(data));
      return "{}";
    }
  });
}
