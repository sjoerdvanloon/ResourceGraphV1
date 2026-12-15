import assert from "node:assert/strict";
import { test } from "node:test";
import type { GraphEvent } from "../src/core/events.ts";
import { caseManagement } from "../src/core/sim/case-management.ts";
import { Simulation } from "../src/core/sim/engine.ts";
import { SCENARIOS } from "../src/core/sim/scenarios.ts";
import { GraphStore } from "../src/core/store.ts";
import { buildStepModel } from "../src/core/steps.ts";
import { buildTimeline, criticalPath, impact, kindStats, percentile, reschedule } from "../src/core/timing.ts";

function storeOf(events: GraphEvent[]): GraphStore {
  const store = new GraphStore();
  store.applyAll(events);
  return store;
}

/** A tiny creation log: user u (100 ms), group g (300 ms), then membership m needing both (50 ms), one slot. */
function tiny(): GraphEvent[] {
  return [
    { event: "run.info", ts: 0, concurrency: 1 },
    { event: "resource.discovered", ts: 0, id: "u", type: "User" },
    { event: "resource.discovered", ts: 0, id: "g", type: "Group" },
    { event: "resource.discovered", ts: 0, id: "m", type: "Membership" },
    { event: "edge.added", ts: 0, from: "m", to: "u", kind: "depends" },
    { event: "edge.added", ts: 0, from: "m", to: "g", kind: "depends" },
    { event: "resource.ready", ts: 0, id: "u" },
    { event: "resource.ready", ts: 0, id: "g" },
    { event: "call.started", ts: 0, call: "c1", resource: "u" },
    { event: "call.succeeded", ts: 100, call: "c1" },
    { event: "call.started", ts: 100, call: "c2", resource: "g" },
    { event: "call.succeeded", ts: 400, call: "c2" },
    { event: "resource.ready", ts: 400, id: "m" },
    { event: "call.started", ts: 400, call: "c3", resource: "m" },
    { event: "call.succeeded", ts: 450, call: "c3" },
  ];
}

test("timing: tasks know their waits and predecessors", () => {
  const tl = buildTimeline(storeOf(tiny()));
  assert.equal(tl.makespan, 450);
  assert.equal(tl.concurrency, 1);
  assert.equal(tl.concurrencyInferred, false);
  const g = tl.byId.get("c2");
  assert.deepEqual([g?.queued, g?.ready, g?.start, g?.end], [0, 0, 100, 400], "the group waited 100 ms for the only slot");
  const m = tl.byId.get("c3");
  assert.deepEqual(m?.preds.sort(), ["c1", "c2"]);
  assert.equal(m?.ready, 400);
});

test("timing: the critical path follows dependencies and slots", () => {
  const tl = buildTimeline(storeOf(tiny()));
  const path = criticalPath(tl);
  assert.deepEqual(path, [
    { task: "c1", waitedFor: "start" },
    { task: "c2", waitedFor: "slot" },
    { task: "c3", waitedFor: "dependency" },
  ]);
  const stats = kindStats(tl, path);
  const group = stats.find((s) => s.kind === "Group");
  assert.equal(group?.criticalMs, 300);
  assert.equal(group?.waitSlotMs, 100);
  assert.equal(stats[0].kind, "Group", "sorted by time on the critical path");
});

test("timing: rescheduling with the recorded durations gives the recorded makespan; faster calls save time", () => {
  const tl = buildTimeline(storeOf(tiny()));
  assert.equal(reschedule(tl, (t) => t.end - t.start).makespan, 450);
  assert.equal(reschedule(tl, (t) => t.end - t.start, 2).makespan, 350, "two slots: user and group at once");
  const result = impact(tl, { faster: 0.5 });
  assert.equal(result.baselineMs, 450);
  const top = result.rows[0];
  assert.equal(top.scope, "all");
  assert.equal(top.makespanMs, 225);
  const group = result.rows.find((r) => r.scope === "kind" && r.kind === "Group");
  assert.equal(group?.savedMs, 150);
  const user = result.rows.find((r) => r.scope === "kind" && r.kind === "User");
  assert.equal(user?.savedMs, 50);
  assert.ok(result.rows.findIndex((r) => r === group) < result.rows.findIndex((r) => r === user), "ranked by time saved");
});

test("timing: a script that awaits one call before asking for the next keeps that order", () => {
  const events: GraphEvent[] = [
    { event: "resource.discovered", ts: 0, id: "a", type: "User" },
    { event: "call.started", ts: 0, call: "c1", resource: "a" },
    { event: "call.succeeded", ts: 100, call: "c1" },
    { event: "resource.discovered", ts: 102, id: "b", type: "User" },
    { event: "call.started", ts: 102, call: "c2", resource: "b" },
    { event: "call.succeeded", ts: 202, call: "c2" },
    // Asked for 500 ms after anything finished: kept at its time from the start of the run.
    { event: "resource.discovered", ts: 702, id: "c", type: "User" },
    { event: "call.started", ts: 702, call: "c3", resource: "c" },
    { event: "call.succeeded", ts: 712, call: "c3" },
  ];
  const tl = buildTimeline(storeOf(events));
  assert.equal(tl.concurrencyInferred, true);
  assert.deepEqual(tl.byId.get("c2")?.preds, ["c1"]);
  assert.equal(tl.byId.get("c2")?.lag, 2);
  assert.equal(tl.byId.get("c3")?.lag, 702);
  assert.equal(reschedule(tl, (t) => t.end - t.start, 10).makespan, 712, "more slots do not reorder a sequential script");
});

test("timing: simulated runs reschedule to (nearly) their own makespan", () => {
  const cases = new Simulation(caseManagement, { seed: 4, concurrency: 6 }, 0, { users: 60, casesPerType: 12 }).runToEnd();
  const cloud = new Simulation(SCENARIOS.find((s) => s.id === "cloud") ?? SCENARIOS[1], { seed: 4, maxNodes: 800, concurrency: 16 }, 0).runToEnd();
  for (const events of [cases, cloud]) {
    const tl = buildTimeline(storeOf(events));
    const base = reschedule(tl, (t) => t.end - t.start).makespan;
    assert.ok(Math.abs(base - tl.makespan) <= tl.makespan * 0.03, `baseline ${base} vs recorded ${tl.makespan}`);
    const path = criticalPath(tl);
    assert.ok(path.length > 1);
    for (let i = 1; i < path.length; i++) {
      const prev = tl.byId.get(path[i - 1].task);
      const cur = tl.byId.get(path[i].task);
      assert.ok(prev && cur && prev.end <= cur.start + 1, "each step starts after the one before it ends");
    }
    const last = tl.byId.get(path[path.length - 1].task);
    assert.equal(last?.end, tl.end);
    const all = impact(tl, { faster: 0.5 }).rows.find((r) => r.scope === "all");
    assert.ok(all && Math.abs(all.makespanMs - base / 2) <= base * 0.02, "everything twice as fast takes half the time");
  }
});

test("percentile uses the nearest rank", () => {
  assert.equal(percentile([], 0.95), 0);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5);
});

/** Activate a user and a risk category (needing the user), then tear both down in reverse order in a later step. */
function teardown(withSteps = true): GraphEvent[] {
  const step = (id: string) => (withSteps ? { step: id } : {});
  const events: GraphEvent[] = [
    { event: "run.info", ts: 0, concurrency: 2 },
    { event: "step.started", ts: 0, step: "a", label: "Activate 2 resources" },
    { event: "resource.discovered", ts: 0, id: "u", type: "User", label: "user-01" },
    { event: "resource.discovered", ts: 0, id: "r", type: "RiskCategory", label: "cat-01" },
    { event: "edge.added", ts: 0, from: "r", to: "u", kind: "depends" },
    { event: "resource.ready", ts: 0, id: "u" },
    { event: "call.started", ts: 0, call: "c1", resource: "u", operation: "activateUser", collection: "User", ...step("a") },
    { event: "call.succeeded", ts: 100, call: "c1" },
    { event: "resource.ready", ts: 100, id: "r" },
    { event: "call.started", ts: 100, call: "c2", resource: "r", operation: "activateRiskCategory", collection: "RiskCategory", ...step("a") },
    { event: "call.succeeded", ts: 250, call: "c2" },
    { event: "step.ended", ts: 250, step: "a" },
    { event: "step.started", ts: 3000, step: "d", label: "Destroy 2 resources" },
    { event: "call.started", ts: 3000, call: "x1", resource: "r", action: "delete", label: "Delete RiskCategory 'cat-01'", operation: "deleteRiskCategory", collection: "RiskCategory", ...step("d") },
    { event: "call.succeeded", ts: 3050, call: "x1" },
    { event: "call.started", ts: 3050, call: "x2", resource: "u", action: "delete", operation: "deleteUser", collection: "User", ...step("d") },
    { event: "call.succeeded", ts: 3080, call: "x2" },
    { event: "step.ended", ts: 3080, step: "d" },
  ];
  return withSteps ? events : events.filter((e) => e.event !== "step.started" && e.event !== "step.ended");
}

test("timing: a teardown delete is labelled as a delete and asked for when its step started", () => {
  const tl = buildTimeline(storeOf(teardown()));
  const delCategory = tl.byId.get("x1");
  const delUser = tl.byId.get("x2");
  assert.equal(delCategory?.action, "delete");
  assert.equal(delCategory?.label, "Delete RiskCategory 'cat-01'", "the call's own label");
  assert.equal(delUser?.label, "Delete user-01", "no label on the call: Delete and the resource's name");
  assert.equal(tl.byId.get("c1")?.action, undefined);
  assert.equal(tl.byId.get("c1")?.label, "user-01");
  assert.deepEqual([delCategory?.queued, delCategory?.ready, delCategory?.start], [3000, 3000, 3000], "no wait from the start of the run");
  // The user's delete needs the category's delete (the category depends on the user).
  assert.deepEqual(delUser?.preds.sort(), ["c1", "x1"]);
  assert.deepEqual([delUser?.queued, delUser?.ready, delUser?.start], [3000, 3050, 3050]);
  assert.equal(tl.taskOf.get("u"), "c1", "a resource's task stays its create, not its delete");
  assert.equal(tl.taskOf.get("r"), "c2");
});

test("timing: without steps a teardown delete is asked for when its resource's create ended", () => {
  const tl = buildTimeline(storeOf(teardown(false)));
  assert.equal(tl.byId.get("x1")?.queued, 250);
  assert.equal(tl.byId.get("x2")?.queued, 100);
});

test("timing: teardown waits are not counted from the start of the run", () => {
  const tl = buildTimeline(storeOf(teardown()));
  assert.equal(tl.makespan, 3080);
  assert.equal(reschedule(tl, (t) => t.end - t.start).makespan, 3080, "the teardown stays after the arrange");
  const path = criticalPath(tl);
  assert.deepEqual(path.slice(-2).map((s) => s.task), ["x1", "x2"]);
  const stats = kindStats(tl, path);
  const user = stats.find((s) => s.kind === "User");
  assert.equal(user?.waitSlotMs, 0);
  assert.equal(user?.waitDependenciesMs, 25, "the user's delete waited 50 ms for the category's delete, its create nothing");
  const model = buildStepModel(storeOf(teardown()), tl);
  const deletes = model.nodes.filter((n) => n.operation.startsWith("delete"));
  assert.deepEqual(Object.fromEntries(deletes.map((n) => [n.name, n.waitMs])), { "Delete risk category": 0, "Delete user": 50 });
  // Between steps a delete needs its create and the deletes of what depends on it, never the create of a dependency.
  const name = (key: string) => model.byKey.get(key)?.name;
  const needs = (step: string) => model.nodes.find((n) => n.name === step)?.needs.map(name).sort();
  assert.deepEqual(needs("Delete user"), ["Activate user", "Delete risk category"]);
  assert.deepEqual(needs("Delete risk category"), ["Activate risk category"]);
});
