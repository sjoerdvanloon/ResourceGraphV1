import assert from "node:assert/strict";
import { test } from "node:test";
import { caseManagement } from "../src/core/sim/case-management.ts";
import { Simulation } from "../src/core/sim/engine.ts";
import { SCENARIOS } from "../src/core/sim/scenarios.ts";
import { buildStepModel, stepImpacts, stepName, stepTotals, worthiest } from "../src/core/steps.ts";
import { GraphStore } from "../src/core/store.ts";
import { buildTimeline } from "../src/core/timing.ts";

function caseRun(params: Record<string, number> = {}, seed = 4) {
  const events = new Simulation(caseManagement, { seed, failureRate: 0 }, 1_000, params).runToEnd();
  const store = new GraphStore();
  store.applyAll(events);
  return { events, store, tl: buildTimeline(store) };
}

test("steps: names read as words", () => {
  assert.equal(stepName("createUser"), "Create user");
  assert.equal(stepName("create CaseType"), "Create case type");
  assert.equal(stepName("deployAPI"), "Deploy API");
  assert.equal(stepName("Gebruikers aanmaken"), "Gebruikers aanmaken");
  assert.equal(stepName("grant_permission"), "Grant permission");
});

test("steps: the case scenario gives eight steps in four collections, in dependency order", () => {
  const { store, tl } = caseRun();
  const model = buildStepModel(store, tl);
  assert.deepEqual(
    model.columns.map((c) => c.title),
    ["Users", "Groups & teams", "Case types", "Cases"],
  );
  const names = model.nodes.map((n) => n.name).sort();
  assert.deepEqual(names, ["Add member", "Create case", "Create case type", "Create group", "Create team", "Create user", "Grant permission", "Link actor"]);
  const byName = (name: string) => model.nodes.find((n) => n.name === name)!;
  assert.equal(byName("Create user").calls, 10);
  assert.equal(byName("Create case").calls, 12);
  assert.equal(byName("Link actor").calls, 24);
  assert.equal(byName("Create user").wave, 1);
  assert.deepEqual(byName("Create case").needs.map((k) => model.byKey.get(k)!.name).sort(), ["Create case type", "Create user"]);
  assert.deepEqual(byName("Link actor").needs.map((k) => model.byKey.get(k)!.name).sort(), ["Create case", "Create user"]);
  assert.ok(byName("Link actor").wave > byName("Create case").wave);
  assert.ok(model.nodes.some((n) => n.critical));
  for (const n of model.nodes) {
    assert.ok(n.busyMs <= tl.makespan + 1 && n.busyMs > 0, n.name);
    assert.ok(n.p95Ms >= n.meanMs * 0.5 && n.totalMs >= n.busyMs - 1, n.name);
  }
  assert.deepEqual(model.attributes, ["caseType", "role"]);

  const waves = buildStepModel(store, tl, "wave");
  assert.equal(waves.columns[0].title, "Wave 1");
  assert.equal(waves.columns[0].sub, "Needs nothing");
  assert.equal(waves.columns.reduce((s, c) => s + c.nodes.length, 0), 8);
});

test("steps: grouping by an attribute splits only the steps whose calls carry it", () => {
  const { store, tl } = caseRun();
  const model = buildStepModel(store, tl, "attr:caseType");
  const cases = model.nodes.filter((n) => n.operation === "createCase");
  assert.equal(cases.length, 3);
  assert.ok(cases.every((n) => n.value && n.name.startsWith("Create case · ")));
  assert.equal(cases.reduce((s, n) => s + n.calls, 0), 12);
  assert.equal(model.nodes.filter((n) => n.operation === "createUser").length, 1);
  assert.deepEqual(model.columns.map((c) => c.title), ["Users", "Groups & teams", "Case types", "Cases"]);
});

test("steps: impact names the slow step, and totals match across runs", () => {
  const { events, store, tl } = caseRun({ "latency.Case": 2500 });
  const model = buildStepModel(store, tl);
  const impacts = stepImpacts(tl, model);
  const best = worthiest(model, impacts);
  assert.equal(best?.node.operation, "createCase");
  assert.ok((best?.savedMs ?? 0) > 1000);
  const totals = stepTotals(events);
  assert.equal(totals.makespan, tl.makespan);
  const key = best!.node.key;
  assert.equal(totals.steps.get(key)?.calls, 12);
  assert.equal(totals.steps.get(key)?.totalMs, best!.node.totalMs);
  assert.equal(totals.worthiest, undefined);
  // With the impact (as the runs matrix asks for it) the saved totals name the same step.
  const withImpact = stepTotals(events, "collection", true);
  assert.equal(withImpact.worthiest?.key, key);
  assert.equal(withImpact.worthiest?.savedMs, best!.savedMs);
});

test("steps: logs without steps fall back to one step per kind, and every scenario emits steps", () => {
  const events = new Simulation(caseManagement, { seed: 3 }, 0).runToEnd();
  const bare = events
    .filter((e) => e.event !== "step.started" && e.event !== "step.ended")
    .map((e) => (e.event === "call.started" ? { ...e, operation: undefined, collection: undefined, step: undefined } : e));
  const store = new GraphStore();
  store.applyAll(bare);
  const model = buildStepModel(store, buildTimeline(store));
  const user = model.nodes.find((n) => n.collection === "User");
  assert.equal(user?.operation, "create User");
  assert.equal(user?.name, "Create user");

  for (const scenario of SCENARIOS) {
    const run = new Simulation(scenario, { seed: 5, maxNodes: 400 }, 0).runToEnd();
    const started = run.filter((e) => e.event === "step.started").length;
    const ended = run.filter((e) => e.event === "step.ended").length;
    assert.ok(started > 1, scenario.id);
    assert.equal(ended, started, `${scenario.id}: every step ends`);
    assert.ok(run.filter((e) => e.event === "call.started").every((e) => e.event === "call.started" && e.operation && e.collection && e.step), scenario.id);
  }
});
