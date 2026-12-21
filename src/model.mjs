import { EchoModelProvider, createProviderFromModel } from "@future-agi/omega-core";
import { OFFLINE_MODEL_ID, createOfflineModel } from "./agents/offline-model.mjs";

/**
 * The model both agents use.
 * - `offline` (default): a deterministic keyless model for the demo and tests (see offline-model.mjs).
 * - `echo`: Omega's built-in echo model; its answers are not JSON, so both agents fall back to their
 *   safe defaults (default briefs; every change goes to a human).
 * - anything else: a `<vendor>:<model>` spec such as `openai:gpt-4o-mini` or
 *   `anthropic:claude-sonnet-4-6`, whose key is read from the vendor's own variable.
 */
export function createModel(spec) {
  if (spec === OFFLINE_MODEL_ID) return createOfflineModel();
  if (spec === "echo") return new EchoModelProvider();
  return createProviderFromModel(spec);
}
