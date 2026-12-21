import { existsSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { assertIntegrations } from "../contracts.mjs";
import { createFakeIntegrations } from "./fake/index.mjs";

const REAL_ENTRY = new URL("./real/index.mjs", import.meta.url);

function nonNegativeInt(env, name) {
  const value = Number(env[name] ?? 0);
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * The integrations the night runs with. `fake` (default) runs offline against
 * `src/integrations/fake/`; `real` loads `src/integrations/real/index.mjs` (owner: Yash), which
 * must export `createRealIntegrations(config, env)`.
 */
export async function loadIntegrations(config, env = process.env) {
  if (config.integrations === "fake") {
    return assertIntegrations(
      createFakeIntegrations({
        dir: config.fakeDir,
        tirionDelayMs: nonNegativeInt(env, "FAKE_TIRION_DELAY_MS"),
        gatePendingChecks: nonNegativeInt(env, "FAKE_GATE_PENDING_CHECKS")
      })
    );
  }
  if (!existsSync(fileURLToPath(REAL_ENTRY))) {
    throw new Error("The real integrations are not built yet (src/integrations/real/index.mjs). Set NIGHTSHIFT_INTEGRATIONS=fake to run offline.");
  }
  const { createRealIntegrations } = await import(REAL_ENTRY.href);
  if (typeof createRealIntegrations !== "function") {
    throw new TypeError("src/integrations/real/index.mjs must export createRealIntegrations(config, env).");
  }
  return assertIntegrations(await createRealIntegrations(config, env));
}
