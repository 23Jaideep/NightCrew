const HALF_DAY_MS = 12 * 60 * 60 * 1000;
const NIGHT_ID = /^[\w.-]{1,64}$/;

function pad(value) {
  return String(value).padStart(2, "0");
}

/**
 * The id of the night `now` belongs to, as the local date of its evening: 23:30 on 21 December and
 * 03:00 on 22 December are both night `2026-12-21`. A night runs from noon to noon, so a scheduler
 * tick at any hour of the night names the same night, and a restart resumes it instead of starting another.
 */
export function nightIdFor(now = new Date()) {
  const evening = new Date(now.getTime() - HALF_DAY_MS);
  return `${evening.getFullYear()}-${pad(evening.getMonth() + 1)}-${pad(evening.getDate())}`;
}

/** Throws unless `id` is safe to use as a folder name. */
export function assertNightId(id) {
  if (!NIGHT_ID.test(id)) throw new TypeError(`A night id may only hold letters, digits, ".", "_" and "-": "${id}".`);
  return id;
}

/**
 * When tonight's run must stop: the next local `HH:MM` after `now`, or `now + hours` when `hours`
 * is given.
 */
export function nightDeadline(now, { nightEnd, hours }) {
  if (hours !== undefined) return new Date(now.getTime() + hours * 60 * 60 * 1000);
  const [hour, minute] = nightEnd.split(":").map(Number);
  const deadline = new Date(now);
  deadline.setHours(hour, minute, 0, 0);
  if (deadline <= now) deadline.setDate(deadline.getDate() + 1);
  return deadline;
}
