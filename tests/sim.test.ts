import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEvent, type GraphEvent } from "../src/core/events.ts";
import { clampSettings, Simulation, type Scenario } from "../src/core/sim/engine.ts";
import { SCENARIOS } from "../src/core/sim/scenarios.ts";
import { GraphStore } from "../src/core/store.ts";

function scenarioById(id: string): Scenario {
  const scenario = SCENARIOS.find((s) => s.id === id);
  assert.ok(scenario, id);
  return scenario;
}

function maxInFlight(events: GraphEvent[]): number {
  let now = 0;
  let max = 0;
  for (const e of events) {
    if (e.event === "call.started") max = Math.max(max, ++now);
    if (e.event === "call.succeeded" || e.event === "call.failed") now--;
  }
  return max;
}

for (const scenario of SCENARIOS.filter((s) => !s.waitForDependencies)) {
  test(`${scenario.name}: builds thousands of resources within the knobs, as valid events`, () => {
    const sim = new Simulation(scenario, { maxNodes: 3000, concurrency: 20, failureRate: 0.05, maxRetries: 2, seed: 7 }, 1_000_000);
    const events = sim.runToEnd();
    assert.equal(sim.done, true);
    for (const e of events) assert.equal(parseEvent(e).ok, true, JSON.stringify(e));
    for (let i = 1; i < events.length; i++) assert.ok(events[i].ts >= events[i - 1].ts, "events come in time order");
    assert.ok(maxInFlight(events) <= 20, "never more calls in flight than the concurrency");
    const store = new GraphStore();
    store.applyAll(events);
    assert.equal(store.stats.ignored, 0);
    assert.ok(store.stats.resources > 1000, `${scenario.id}: only ${store.stats.resources} resources`);
    assert.ok(store.stats.resources <= 3000);
    assert.equal(store.stats.inFlight, 0);
    assert.equal(store.stats.byState.in_progress, 0);
    assert.equal(store.stats.byState.pending, 0, "every discovered resource got its call");
    assert.ok(store.stats.retries > 0);
    for (const r of store.resources.values()) assert.ok(scenario.types.includes(r.type), `${scenario.id}: unexpected type ${r.type}`);
  });
}

test("the same seed and knobs give the same run; another seed a different one", () => {
  const scenario = scenarioById("cloud");
  const a = new Simulation(scenario, { seed: 3, maxNodes: 500 }).runToEnd();
  const b = new Simulation(scenario, { seed: 3, maxNodes: 500 }).runToEnd();
  const c = new Simulation(scenario, { seed: 4, maxNodes: 500 }).runToEnd();
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test("no failures without a failure rate; every call fails without retries at 100%", () => {
  const ok = new Simulation(scenarioById("crawler"), { failureRate: 0, maxNodes: 300 }).runToEnd();
  assert.equal(ok.filter((e) => e.event === "call.failed" || e.event === "call.retried").length, 0);
  const sim = new Simulation(scenarioById("crawler"), { maxNodes: 300 });
  // failureRate is clamped to 0.5 at most; force every attempt to fail by reaching past the knob.
  (sim.settings as { failureRate: number }).failureRate = 1;
  (sim.settings as { maxRetries: number }).maxRetries = 0;
  const bad = sim.runToEnd();
  assert.deepEqual([...new Set(bad.map((e) => e.event))].sort(), ["call.failed", "call.started", "resource.discovered", "run.info", "step.ended", "step.started"]);
});

test("drainUntil moves the clock in steps and gives each event once", () => {
  const whole = new Simulation(scenarioById("packages"), { maxNodes: 400, seed: 9 }, 0).runToEnd();
  const sim = new Simulation(scenarioById("packages"), { maxNodes: 400, seed: 9 }, 0);
  const stepped: GraphEvent[] = [];
  for (let t = 0; !sim.done; t += 37) stepped.push(...sim.drainUntil(t));
  assert.deepEqual(stepped, whole);
});

test("the package resolver shares popular packages (dependency edges), the crawler links back", () => {
  for (const scenario of [scenarioById("crawler"), scenarioById("packages")]) {
    const events = new Simulation(scenario, { maxNodes: 2000, seed: 2 }).runToEnd();
    assert.ok(events.filter((e) => e.event === "edge.added").length > 20, scenario.id);
  }
});

test("clampSettings keeps knobs inside their limits", () => {
  const s = clampSettings({ concurrency: 0, failureRate: 2, maxNodes: Number.NaN });
  assert.equal(s.concurrency, 1);
  assert.equal(s.failureRate, 0.5);
  assert.equal(s.maxNodes, 3000);
});
