#!/usr/bin/env node
/**
 * A stand-in for `tirion -C <dir> --prompt - --format jsonl --result-file <file> ...`, for the tirion
 * adapter tests. `FAKE_TIRION_MODE` (passed through TIRION_PASS_ENV) picks what it does:
 * edit (default), nochange, fail, selfcommit, hang.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const dir = option("-C");
const resultFile = option("--result-file");
const lastMessageFile = args.includes("--output-last-message") ? option("--output-last-message") : undefined;
const structured = args.includes("--output-schema");
const mode = process.env.FAKE_TIRION_MODE ?? "edit";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString("utf8");

const emit = (type, data) => process.stdout.write(`${JSON.stringify({ type, data })}\n`);
const result = (fields) => writeFileSync(resultFile, JSON.stringify({ schema_version: 1, ...fields }));
emit("fake.started", { mode, args, prompt, sawSecret: process.env.NIGHTSHIFT_TEST_SECRET !== undefined });

if (mode === "hang") await new Promise((resolve) => setTimeout(resolve, 60_000));
if (mode === "fail") {
  writeFileSync(join(dir, "src/a.js"), "half-made edit\n");
  result({ exit_code: 1, exit_classification: "incomplete", error: "stopped at the step limit" });
  process.exit(1);
}
if (mode === "edit" || mode === "selfcommit") writeFileSync(join(dir, "src/a.js"), "export const a = 2;\n");
if (mode === "selfcommit") {
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  execFileSync("git", ["-c", "user.name=Tirion", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-am", "tirion's own commit"], { cwd: dir });
}
const summary = mode === "nochange" ? "Nothing needed changing." : "Removed the unused variable.";
if (lastMessageFile) writeFileSync(lastMessageFile, `${structured ? "(see structured output)" : summary}\n`);
result({ exit_code: 0, exit_classification: "success", ...(structured ? { structured_output: { summary, filesChanged: ["src/a.js"], confident: true } } : {}) });
emit("fake.finished", { summary });
