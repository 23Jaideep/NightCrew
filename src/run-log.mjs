import { join } from "node:path";
import { appendLine } from "./fs-atomic.mjs";

/** `2026-12-21T02:00:00.000Z` becomes `2026-12-21T02-00-00-000Z`, which is a valid file name on Windows. */
export function fileSafeTimestamp(date = new Date()) {
  return date.toISOString().replaceAll(/[:.]/g, "-");
}

/** The folder every artefact of one night is written to: logs, Tirion transcripts, the morning report. */
export function nightRunsDir(runsDir, nightId) {
  return join(runsDir, nightId);
}

/**
 * A timestamped, line-per-entry log of one process's work on one night, written to
 * `runs/<night>/<process start time>.log`. Each line is `<ISO time> <event> <JSON details>`, and
 * each line is written synchronously, so the log is complete up to the moment a process dies. A
 * restarted process opens a new file, so a crash and its recovery are two files for one night.
 */
export class RunLog {
  constructor(runsDir, nightId, { now = () => new Date(), echo } = {}) {
    this.now = now;
    this.echo = echo;
    this.file = join(nightRunsDir(runsDir, nightId), `${fileSafeTimestamp(now())}.log`);
  }

  write(event, details = {}) {
    const line = `${this.now().toISOString()} ${event} ${JSON.stringify(details)}`;
    appendLine(this.file, line);
    this.echo?.(line);
  }
}
