import { existsSync, readFileSync, rmSync } from "node:fs";
import process from "node:process";
import { writeFileAtomic } from "./fs-atomic.mjs";

export const DEFAULT_STALE_MS = 2 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;

/** True when a process with this id is running. */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export function readLock(file) {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Whether the lock in `file` is held by a live process with a recent heartbeat. */
export function lockIsHeld(file, { now = Date.now(), staleMs = DEFAULT_STALE_MS } = {}) {
  const lock = readLock(file);
  if (!lock) return false;
  const fresh = now - Date.parse(lock.heartbeatAt) < staleMs;
  return fresh && isProcessAlive(lock.pid);
}

/**
 * Takes the night's lock, so two scheduler ticks never work on one night at once. A lock left by a
 * process that died, or whose heartbeat is older than `staleMs`, is taken over and reported as `previous`.
 * Returns undefined when another live process holds it.
 */
export function acquireLock(file, { staleMs = DEFAULT_STALE_MS, heartbeatMs = HEARTBEAT_MS } = {}) {
  const previous = readLock(file);
  if (previous && previous.pid !== process.pid && lockIsHeld(file, { staleMs })) return undefined;

  const startedAt = new Date().toISOString();
  const write = () => writeFileAtomic(file, JSON.stringify({ pid: process.pid, startedAt, heartbeatAt: new Date().toISOString() }));
  write();
  const timer = setInterval(write, heartbeatMs);
  timer.unref();

  return {
    previous,
    release() {
      clearInterval(timer);
      if (readLock(file)?.pid === process.pid) rmSync(file, { force: true });
    }
  };
}
