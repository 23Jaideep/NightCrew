import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendLine, writeFileAtomic } from "./fs-atomic.mjs";

/**
 * Keeps the latest workflow checkpoint of each nightly epoch on disk, one file per epoch, plus an
 * append-only history for inspection. The runner awaits `save` after every superstep, so a step's
 * result is on disk before the next step starts.
 */
export class CheckpointStore {
  constructor(dir) {
    this.dir = dir;
  }

  fileFor(epochId) {
    return join(this.dir, `${epochId}.json`);
  }

  save(epochId, { checkpoint, workflowId, workflowRunId }) {
    const record = { epochId, workflowId, workflowRunId, savedAt: new Date().toISOString(), checkpoint };
    writeFileAtomic(this.fileFor(epochId), JSON.stringify(record, null, 2));
    appendLine(
      join(this.dir, "history.jsonl"),
      JSON.stringify({
        savedAt: record.savedAt,
        epochId,
        workflowRunId,
        phase: checkpoint.phase,
        superstep: checkpoint.superstep,
        completed: checkpoint.completedNodeIds,
        next: checkpoint.nextNodeIds
      })
    );
    return record;
  }

  /** The saved record for `epochId`, or undefined when that epoch has never checkpointed. */
  load(epochId) {
    const file = this.fileFor(epochId);
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, "utf8"));
  }
}
