// Runs the tests and fails when any test is skipped or marked todo (ArchitectureV1 rule 33: a skipped test is not a pass).
import { spawnSync } from "node:child_process";

const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "tests/**/*.test.ts"], { encoding: "utf8" });
process.stdout.write(r.stdout.split("\n").filter((l) => /^# (tests|pass|fail|skip|todo)/.test(l) || /^not ok/.test(l)).join("\n") + "\n");
if (r.status !== 0) {
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.status ?? 1);
}
const count = (k) => Number(new RegExp(`^# ${k} (\\d+)`, "m").exec(r.stdout)?.[1] ?? NaN);
const skipped = count("skipped");
const todo = count("todo");
if (Number.isNaN(skipped) || Number.isNaN(todo)) {
  console.error("Could not read the skipped/todo counts from the test output.");
  process.exit(1);
}
if (skipped || todo) {
  console.error(`Tests skipped (${skipped}) or todo (${todo}): not allowed.`);
  process.exit(1);
}
