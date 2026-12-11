import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEvent, type GraphEvent } from "../src/core/events.ts";
import { caseManagement } from "../src/core/sim/case-management.ts";
import { clampParams, Simulation } from "../src/core/sim/engine.ts";
import { GraphStore } from "../src/core/store.ts";

function run(settings: Record<string, number> = {}, params: Record<string, number> = {}) {
  const sim = new Simulation(caseManagement, { seed: 5, ...settings }, 1_000_000, params);
  const events = sim.runToEnd();
  const store = new GraphStore();
  store.applyAll(events);
  return { sim, events, store };
}

function countOf(store: GraphStore, type: string): number {
  return store.stats.byType.get(type) ?? 0;
}

test("case management: the defaults create 10 users, their groups and teams, permissions and cases", () => {
  const { sim, events, store } = run({ failureRate: 0 });
  assert.equal(sim.done, true);
  for (const e of events) assert.equal(parseEvent(e).ok, true, JSON.stringify(e));
  assert.equal(countOf(store, "User"), 10);
  assert.equal(countOf(store, "Group"), 3);
  assert.equal(countOf(store, "Team"), 2);
  assert.equal(countOf(store, "CaseType"), 3);
  assert.equal(countOf(store, "Case"), 12);
  assert.ok(countOf(store, "Membership") >= 20, "every user joins a group and a team");
  assert.ok(countOf(store, "Permission") >= 6, "every case type gives at least a group and a team a role");
  assert.equal(store.stats.byState.done, store.stats.resources);
  assert.equal(store.info.name, "Case management");
  assert.equal(store.info.concurrency, 8);
  for (const r of store.resources.values()) {
    if (r.type === "Case") assert.equal(r.dependsOn.length, 2, "a case needs its case type and its reporter");
    if (r.type === "Actor") assert.equal(r.dependsOn.length, 2, "an actor needs its case and its user");
    if (r.type === "Membership" || r.type === "Permission") assert.equal(r.dependsOn.length, 2);
  }
});

test("case management: nothing starts before what it needs is created, and the concurrency holds", () => {
  const { events, store } = run({ concurrency: 4, failureRate: 0 }, { users: 40, casesPerType: 10 });
  const createdAt = new Map<string, number>();
  const readyAt = new Map<string, number>();
  const callResources = new Map<string, string[]>();
  let inFlight = 0;
  for (const e of events) {
    if (e.event === "resource.ready") readyAt.set(e.id, e.ts);
    if (e.event === "call.started") {
      inFlight++;
      assert.ok(inFlight <= 4);
      const ids = e.resources ?? [e.resource as string];
      callResources.set(e.call, ids);
      for (const id of ids)
        for (const dep of store.resources.get(id)?.dependsOn ?? []) {
          const at = createdAt.get(dep);
          assert.ok(at !== undefined && at <= e.ts, `${id} started before ${dep} was created`);
        }
    }
    if (e.event === "call.succeeded") {
      inFlight--;
      for (const id of callResources.get(e.call) ?? []) createdAt.set(id, e.ts);
    }
  }
  assert.equal(readyAt.size, store.stats.resources, "every resource says when it was ready");
  for (const r of store.resources.values()) {
    assert.equal(r.readyAt, readyAt.get(r.id));
    assert.ok((r.readyAt ?? 0) <= (r.firstStart ?? 0));
  }
});

test("case management: batch calls create several resources of one kind in one call", () => {
  const { events, store } = run({ failureRate: 0 }, { users: 30, "batch.Membership": 5, "batch.Case": 4 });
  const batches = events.filter((e): e is Extract<GraphEvent, { event: "call.started" }> => e.event === "call.started" && !!e.resources);
  assert.ok(batches.length > 0);
  for (const b of batches) {
    const types = new Set(b.resources?.map((id) => store.resources.get(id)?.type));
    assert.equal(types.size, 1, "a batch holds one kind");
    assert.ok((b.resources?.length ?? 0) <= 5);
  }
  assert.ok(batches.some((b) => store.resources.get(b.resource as string)?.type === "Case"));
  assert.equal(store.stats.byState.done, store.stats.resources, "every batched resource is created");
  assert.ok(store.stats.callsStarted < store.stats.resources, "fewer calls than resources");
});

test("case management: a failed resource fails what depends on it, without starting a call for it", () => {
  const sim = new Simulation(caseManagement, { seed: 11 }, 0, { users: 30 });
  (sim.settings as { failureRate: number }).failureRate = 0.6;
  (sim.settings as { maxRetries: number }).maxRetries = 0;
  const events = sim.runToEnd();
  assert.equal(sim.done, true);
  const store = new GraphStore();
  store.applyAll(events);
  const lost = [...store.resources.values()].filter((r) => r.state === "failed" && r.calls.length === 0);
  assert.ok(lost.length > 0, "some resources never got a call");
  for (const r of lost) assert.ok(r.dependsOn.some((d) => store.resources.get(d)?.state === "failed"));
  assert.equal(store.stats.byState.pending, 0);
  assert.equal(store.stats.byState.in_progress, 0);
});

test("case management: knobs are clamped and a larger run stays deterministic", () => {
  assert.equal(clampParams(caseManagement, { users: 99999 }).users, 2000);
  assert.equal(clampParams(caseManagement, {}).users, 10);
  const params = { users: 200, groups: 12, teams: 6, caseTypes: 10, casesPerType: 20 };
  const a = run({}, params);
  const b = run({}, params);
  assert.deepEqual(a.events, b.events);
  assert.ok(a.store.stats.resources > 600, `only ${a.store.stats.resources}`);
});
