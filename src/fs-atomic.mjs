import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// On Windows a rename can fail for a moment while another process (antivirus, OneDrive sync) has
// the target open. These codes are retried a few times before the error is raised.
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 50;

const pause = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(pause, 0, 0, ms);
}

/**
 * Writes `data` to `file` so that a crash at any moment leaves either the old file or the new one,
 * never a half-written file: the data goes to a temporary file first, which is renamed over the target.
 */
export function writeFileAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, data);
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(temp, file);
      return;
    } catch (error) {
      if (attempt >= RENAME_ATTEMPTS || !TRANSIENT_RENAME_CODES.has(error.code)) throw error;
      sleepSync(RENAME_BACKOFF_MS * attempt);
    }
  }
}

/** Appends one line to `file`, creating its directory first. The write is synchronous. */
export function appendLine(file, line) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${line}\n`);
}
