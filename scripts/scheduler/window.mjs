/**
 * The night window the scheduler ticks in: from a start time (`--start`, e.g. 22:00) to
 * `NIGHT_WINDOW_END` (e.g. 07:00), in local time, possibly across midnight.
 *
 * Shared by `install.mjs` (which turns the window into a Task Scheduler trigger or a crontab line)
 * and `tick.mjs` (which only lets a tick through inside the window).
 */

export const DAY_MINUTES = 24 * 60;
/** A night id runs from noon to noon (src/night.mjs), so a window must not contain noon. */
const NOON = 12 * 60;
const CLOCK = /^(\d{1,2}):(\d{2})$/;

const pad = (value) => String(value).padStart(2, "0");

/** `"22:00"` -> minutes after midnight. Throws a TypeError naming `name` otherwise. */
export function parseClock(value, name = "--start") {
  const match = CLOCK.exec(String(value ?? "").trim());
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
    throw new TypeError(`${name} must be a time like 22:00, not "${value}".`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatClock(minutes) {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Minutes from `from` forward to `to`, across midnight when needed (0 when equal). */
export function minutesBetween(from, to) {
  return (to - from + DAY_MINUTES) % DAY_MINUTES;
}

/** Whether minute-of-day `minute` is in [start, end). */
export function inWindow(minute, start, end) {
  return minutesBetween(start, minute) < minutesBetween(start, end);
}

export function minuteOfDay(date) {
  return date.getHours() * 60 + date.getMinutes();
}

/**
 * The checked window. Throws a RangeError when it is empty or crosses noon (it would then span two
 * night ids, and the second half would start a new night instead of resuming this one).
 */
export function nightWindow(startText, endText) {
  const start = parseClock(startText, "--start");
  const end = parseClock(endText, "NIGHT_WINDOW_END");
  if (start === end) throw new RangeError(`The night window is empty: --start and NIGHT_WINDOW_END are both ${formatClock(start)}.`);
  if (start !== NOON && inWindow(NOON, start, end)) {
    throw new RangeError(`The night window ${formatClock(start)}-${formatClock(end)} crosses noon, where a new night id starts. Start it at 12:00 or later, or end it by 12:00.`);
  }
  return { start, end, minutes: minutesBetween(start, end), startText: formatClock(start), endText: formatClock(end) };
}

/** The hours of the day (ascending) that have at least one minute inside the window. */
export function coveringHours({ start, end }) {
  const hours = new Set();
  for (let minute = 0; minute < DAY_MINUTES; minute += 1) {
    if (inWindow(minute, start, end)) hours.add(Math.floor(minute / 60));
  }
  return [...hours].sort((a, b) => a - b);
}

/** `[0,1,2,22,23]` -> `"0-2,22-23"` (a crontab hour field). */
export function hourRanges(hours) {
  const ranges = [];
  for (const hour of hours) {
    const last = ranges.at(-1);
    if (last && hour === last[1] + 1) last[1] = hour;
    else ranges.push([hour, hour]);
  }
  return ranges.map(([from, to]) => (from === to ? String(from) : `${from}-${to}`)).join(",");
}
