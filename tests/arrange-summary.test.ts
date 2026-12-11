import assert from "node:assert/strict";
import { test } from "node:test";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS } from "../src/core/arrange/examples.ts";
import { SimEnvironment, simulateArrangement } from "../src/core/arrange/simulate.ts";
import { runView } from "../src/core/arrange/summary.ts";

const leave = EXAMPLE_ARRANGEMENTS.find((a) => a.id === "leave-request-team")!;

test("run view: waves of steps with a state, the sentence and what was handed over", () => {
  const run = simulateArrangement(leave, EXAMPLE_BLOCKS, { seed: 3, tests: true });
  const view = runView(run.events, leave, EXAMPLE_BLOCKS);
  assert.equal(view.ready, true);
  assert.deepEqual(view.waves.map((w) => w.wave), [1, 2, 3]);
  const steps = view.waves.flatMap((w) => w.steps);
  assert.ok(steps.every((s) => s.state === "created" || s.state === "retried"), "a first run creates everything");
  assert.equal(view.waves.filter((w) => w.steps.some((s) => s.critical)).length, 3, "each wave has the step it waits for");
  assert.match(view.sentence, /^Ready in [\d.]+ s\. The slowest step is /);
  assert.match(view.simpleSentence, /^Everything was ready in \d+ seconds?\./);
  assert.equal(view.handed.length, 57);
  assert.ok(view.handed.every((h) => h.externalId && h.name));
  assert.equal(view.tests.length, leave.tests);
  for (const s of steps) assert.ok(s.waitMs + s.busyMs <= view.makespanMs + 1, `${s.label} fits in the run`);
});

test("run view: a second run in the same pipeline reuses the shared steps; old runs count from their calls", () => {
  const env = new SimEnvironment({ pipeline: 1, items: {} }, leave.suite);
  simulateArrangement(leave, EXAMPLE_BLOCKS, { seed: 3, env });
  const again = runView(simulateArrangement(leave, EXAMPLE_BLOCKS, { seed: 4, env }).events, leave, EXAMPLE_BLOCKS);
  const users = again.waves.flatMap((w) => w.steps).find((s) => s.node === "users")!;
  assert.equal(users.state, "reused");
  assert.ok(again.handed.some((h) => h.action === "reused"));
  assert.match(again.sentence, /reused/);

  const old = simulateArrangement(leave, EXAMPLE_BLOCKS, { seed: 3 }).events.filter((e) => e.event !== "arrange.item");
  const view = runView(old, leave, EXAMPLE_BLOCKS);
  assert.equal(view.handed.length, 0);
  assert.equal(view.waves.flatMap((w) => w.steps).find((s) => s.node === "cases")!.state, "created");
});

test("run view: a failed step makes the run not ready", () => {
  const run = simulateArrangement(leave, EXAMPLE_BLOCKS, { seed: 3, failureRate: 1, retries: 0 });
  const view = runView(run.events, leave, EXAMPLE_BLOCKS);
  assert.equal(view.ready, false);
  assert.match(view.sentence, /^Not ready: /);
  assert.ok(view.handed.some((h) => h.action === "failed"));
});
