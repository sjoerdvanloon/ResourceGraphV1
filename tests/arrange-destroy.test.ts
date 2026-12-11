import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONTRACT_VERSION,
  destroyRequest,
  destroyWaves,
  exampleRequest,
  parseArrangeRequest,
  planDestroy,
  planRequest,
  requestAction,
  resultFromEvents,
  type ArrangeRequest,
  type DestroyResource,
} from "../src/core/arrange/contract.ts";
import { simulateDestroy } from "../src/core/arrange/destroy.ts";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS } from "../src/core/arrange/examples.ts";
import { actionOf, eventsFromResult, runSourceLabel, runStatus } from "../src/core/arrange/requests.ts";
import { simulateArrangement } from "../src/core/arrange/simulate.ts";
import { runView } from "../src/core/arrange/summary.ts";
import { parseEvent } from "../src/core/events.ts";
import { makeRun } from "../src/core/runs.ts";
import { GraphStore } from "../src/core/store.ts";

const leave = EXAMPLE_ARRANGEMENTS.find((a) => a.id === "leave-request-team")!;
const stored = { arrangements: EXAMPLE_ARRANGEMENTS, blocks: EXAMPLE_BLOCKS };
const arrangeReq = (): ArrangeRequest => ({ ...exampleRequest(leave, "482"), requestId: "req-482" });

/** An arrange run of the example, simulated, and its result. */
function arranged() {
  const plan = planRequest(arrangeReq(), stored);
  if ("errors" in plan) throw new Error(plan.errors.join(" "));
  const sim = simulateArrangement(plan.arrangement, EXAMPLE_BLOCKS, { seed: 3, failureRate: 0, naming: plan.naming });
  const result = resultFromEvents({ requestId: "req-482", runId: "run-1", arrangement: plan.arrangement }, plan.resolved, sim.events);
  return { plan, events: sim.events, result };
}

test("contract v2: version 1 requests still read as arrange; v2 says arrange or destroy", () => {
  assert.equal(CONTRACT_VERSION, 2);
  const v1 = { ...arrangeReq(), version: 1 } as Record<string, unknown>;
  delete v1.action;
  const p1 = parseArrangeRequest(v1);
  assert.ok(p1.ok, JSON.stringify(p1));
  if (p1.ok) assert.equal(requestAction(p1.request), "arrange");
  // A version 1 request has no action field.
  assert.equal(parseArrangeRequest({ ...v1, action: "destroy" }).ok, false);
  // A version 2 request must say what it does.
  const noAction = { ...arrangeReq() } as Record<string, unknown>;
  delete noAction.action;
  assert.equal(parseArrangeRequest(noAction).ok, false);
  // A destroy needs a target, not an arrangement.
  const d = destroyRequest("run-1", arrangeReq());
  assert.ok(parseArrangeRequest(d).ok);
  const noTarget = parseArrangeRequest({ ...d, target: undefined });
  assert.equal(noTarget.ok, false);
  if (!noTarget.ok) assert.match(noTarget.errors.join(" "), /target/);
  const badResource = parseArrangeRequest({ ...d, target: { resources: [{ key: "u", kind: "User" }] } });
  assert.equal(badResource.ok, false);
  if (!badResource.ok) assert.match(badResource.errors.join(" "), /externalId/);
  assert.equal(parseArrangeRequest({ ...d, version: 3 }).ok, false);
});

test("destroy: cases and actors first, then permissions and memberships, then case types, teams, groups, users", () => {
  const r = (key: string, kind: string, needs?: string[]): DestroyResource => ({ key, kind, externalId: `x-${key}`, needs });
  const byKind = destroyWaves([r("u", "User"), r("g", "Group"), r("m", "Membership"), r("c", "Case"), r("a", "Actor"), r("t", "CaseType"), r("p", "Permission")]);
  assert.deepEqual(
    byKind.map((w) => w.map((x) => x.kind).sort()),
    [["Actor", "Case"], ["Membership", "Permission"], ["CaseType", "Group", "User"]],
  );
  // With `needs`, what belongs to something goes before it.
  const byNeeds = destroyWaves([r("u", "User"), r("g", "Group"), r("m", "Membership", ["u", "g"])]);
  assert.deepEqual(byNeeds.map((w) => w.map((x) => x.key).sort()), [["m"], ["g", "u"]]);
});

test("destroy: a run's target is what it made, deleted in reverse blueprint order", () => {
  const { plan, result } = arranged();
  const d = destroyRequest("run-1", arrangeReq());
  const dp = planDestroy(d, stored, (id) => (id === "run-1" ? { result } : undefined));
  assert.ok(!("errors" in dp), JSON.stringify(dp));
  if ("errors" in dp) return;
  const made = result.resources.filter((x) => x.action === "created");
  assert.equal(dp.resources.length, made.length);
  assert.ok(dp.arrangement, "the arrangement is found from the run's result");
  // Wave by wave, the blueprint's waves go down.
  const waveOf = (key: string) => plan.items.find((i) => i.key === key)!.wave;
  const waves = dp.waves.map((w) => Math.max(...w.map((x) => waveOf(x.key))));
  for (let i = 1; i < waves.length; i++) assert.ok(waves[i] < waves[i - 1], `waves go down: ${waves.join(",")}`);
  assert.ok("errors" in planDestroy(d, stored, () => undefined));
});

test("destroy simulator: the graph starts full and empties, deleting then deleted; failures stay visible", () => {
  const { events: arrangeEvents, result } = arranged();
  const dp = planDestroy(destroyRequest("run-1", arrangeReq()), stored, () => ({ result }));
  if ("errors" in dp) throw new Error(dp.errors.join(" "));
  const failKey = dp.waves[0][0].key;
  const sim = simulateDestroy(dp, { seed: 5, from: arrangeEvents, failureRate: (r) => (r.key === failKey ? 1 : 0), retries: 1 });
  for (const e of sim.events) assert.ok(parseEvent(e).ok, JSON.stringify(e));
  assert.equal(sim.events[0].event, "run.info");
  const store = new GraphStore();
  // Before any call: every resource is done.
  const firstCall = sim.events.findIndex((e) => e.event === "call.started");
  store.applyAll(sim.events.slice(0, firstCall));
  assert.equal(store.info.action, "destroy");
  assert.equal(store.stats.byState.done, store.resources.size);
  // Mid-way some are deleting.
  store.apply(sim.events[firstCall]);
  assert.ok(store.stats.byState.deleting >= 1);
  store.applyAll(sim.events.slice(firstCall + 1));
  assert.equal(sim.failed, 1);
  assert.equal(store.resources.get(failKey)?.state, "failed");
  assert.equal(store.stats.byState.deleted, dp.resources.length - 1);
  // What the run reused (not made by it) stays done.
  const reused = result.resources.filter((x) => x.action === "reused").length;
  assert.equal(store.stats.byState.done, reused);
  const res = resultFromEvents({ requestId: "d", runId: "run-2", arrangement: dp.arrangement!, action: "destroy" }, dp.resolved, sim.events);
  assert.equal(res.action, "destroy");
  assert.equal(res.status, "failed");
  assert.deepEqual(res.handles, {});
  const ok = simulateDestroy(dp, { seed: 5, from: arrangeEvents, failureRate: 0 });
  assert.equal(resultFromEvents({ requestId: "d", runId: "run-3", arrangement: dp.arrangement!, action: "destroy" }, dp.resolved, ok.events).status, "destroyed");
});

test("destroy simulator: without the arrange events, a graph from target resources with needs", () => {
  const resources: DestroyResource[] = [
    { key: "u1", kind: "User", externalId: "user-1", name: "user-01" },
    { key: "g1", kind: "Group", externalId: "group-1", name: "group-01" },
    { key: "m1", kind: "Membership", externalId: "m-1", needs: ["u1", "g1"] },
  ];
  const sim = simulateDestroy({ resources, waves: destroyWaves(resources) }, { failureRate: 0 });
  const store = new GraphStore();
  store.applyAll(sim.events);
  assert.equal(store.resources.size, 3);
  assert.equal(store.stats.byState.deleted, 3);
  const first = sim.events.find((e) => e.event === "call.started");
  assert.equal(first && "resource" in first ? first.resource : "", "m1");
});

test("runs list: action, source and status of a saved run; a result without events still makes a graph", () => {
  const { events, result } = arranged();
  const arrange = makeRun({ name: "Leave request · request req-482", source: "simulated", events, scenario: "arrange:leave-request-team" });
  assert.equal(actionOf(arrange), "arrange");
  assert.equal(runSourceLabel(arrange), "Request (simulated)");
  assert.equal(runStatus(arrange), "ready");
  const history = makeRun({ name: "Leave request · pipeline 4", source: "simulated", events, scenario: "arrange:leave-request-team", settings: { pipeline: 4 } });
  assert.equal(runSourceLabel(history), "Pipeline 4 (simulated)");
  const dp = planDestroy(destroyRequest("run-1", arrangeReq()), stored, () => ({ result }));
  if ("errors" in dp) throw new Error(dp.errors.join(" "));
  const destroyEvents = simulateDestroy(dp, { from: events, failureRate: 0 }).events;
  const destroy = makeRun({ name: "Destroy · request req-482-destroy", source: "simulated", events: destroyEvents, scenario: "destroy:leave-request-team" });
  assert.equal(actionOf(destroy), "destroy");
  assert.equal(runStatus(destroy), "destroyed");
  const log = makeRun({ name: "a log", source: "replayed", events });
  assert.equal(actionOf(log), undefined);
  assert.equal(runSourceLabel(log), "Event log");
  // A deleted item is not a failure in the run's summary.
  assert.equal(runView(destroyEvents).ready, true);
  // A result file without events: one resource per item, in its final state.
  const graph = eventsFromResult({ ...result, events: undefined });
  for (const e of graph) assert.ok(parseEvent(e).ok, JSON.stringify(e));
  const store = new GraphStore();
  store.applyAll(graph);
  assert.equal(store.resources.size, result.resources.length);
  assert.equal(store.stats.byState.done, result.resources.length);
  assert.equal(store.items.size, result.resources.length);
});
