import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What one night on the fake fixture issues must come to: `<status>/<attempts>` per file. */
export const EXPECTED_NIGHT = Object.freeze({
  "src/pricing.js": "passed/2",
  "src/cart.js": "passed/1",
  "src/legacy/report.js": "failed/3",
  "src/utils.js": "passed/1",
  "src/messages.js": "passed/2",
  "src/config.js": "needs_human/0"
});

export function outcomesByFile(items) {
  return Object.fromEntries(items.map((item) => [item.file, `${item.status}/${item.attempts.length}`]));
}

export function tempDir(prefix = "nightshift-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}
