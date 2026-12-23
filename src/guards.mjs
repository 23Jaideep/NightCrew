import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic checks on Tirion's diff for fixes that silence a Sonar rule instead of fixing the
 * code. They catch what tests, lint and the quality gate cannot see (last night: tabIndex removed to
 * satisfy S6845), so a small review model cannot approve such a change.
 */
const FOCUSABLE = /tabIndex=(\{0\}|"0")/;
const UNFOCUSABLE = /tabIndex=(\{-1\}|"-1")/;
const SUPPRESSION = /eslint-disable|NOSONAR|@ts-ignore|@ts-expect-error/;
const BUTTON_ROLE = /role=["']button["']/;
const ACTIVATION = /onKeyDown|onClick/;

/** Added and removed lines per file of a unified diff. */
function splitPatch(patch) {
  const files = new Map();
  let current;
  for (const line of String(patch ?? "").split("\n")) {
    if (line.startsWith("+++ ")) {
      current = line.slice(4).replace(/^b\//, "").trim();
      files.set(current, { added: [], removed: [] });
    } else if (current && !line.startsWith("--- ")) {
      if (line.startsWith("+")) files.get(current).added.push(line.slice(1));
      else if (line.startsWith("-")) files.get(current).removed.push(line.slice(1));
    }
  }
  return files;
}

const count = (lines, pattern) => lines.filter((line) => pattern.test(line)).length;

function hasActivation(file) {
  return !existsSync(file) || ACTIVATION.test(readFileSync(file, "utf8"));
}

/** `{ passed, findings }` for a diff; `root` is the worktree, read to check the changed files. */
export function diffGuards(patch, { root } = {}) {
  const findings = [];
  for (const [file, { added, removed }] of splitPatch(patch)) {
    if (count(removed, FOCUSABLE) > count(added, FOCUSABLE)) {
      findings.push(`${file}: keyboard focus (tabIndex=0) was removed; keep the element focusable and make it interactive instead.`);
    }
    if (count(added, UNFOCUSABLE) > count(removed, UNFOCUSABLE)) {
      findings.push(`${file}: tabIndex=-1 takes the element out of the keyboard tab order; keep tabIndex=0 and make it interactive instead.`);
    }
    if (added.some((line) => SUPPRESSION.test(line))) {
      findings.push(`${file}: the change suppresses a check (eslint-disable, NOSONAR or @ts-ignore) instead of fixing the code.`);
    }
    if (root && count(added, BUTTON_ROLE) > count(removed, BUTTON_ROLE) && !hasActivation(join(root, file))) {
      findings.push(`${file}: role="button" was added but nothing handles activation; add onKeyDown for Enter and Space (or onClick).`);
    }
  }
  return { passed: findings.length === 0, findings };
}
