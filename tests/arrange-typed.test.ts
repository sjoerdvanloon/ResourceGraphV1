import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { planDestroy, resultFromEvents } from "../src/core/arrange/contract.ts";
import { simulateDestroy } from "../src/core/arrange/destroy.ts";
import { runView } from "../src/core/arrange/summary.ts";
import { eventsFromTypedResult, findCycle, isTyped, parseTypedRequest, parseTypedResult, simulateTyped, typedDestroyPlan, typedWaves, type TypedRequest, type TypedResource } from "../src/core/arrange/typed.ts";
import { parseEvent } from "../src/core/events.ts";
import { GraphStore } from "../src/core/store.ts";

// The C# tests (dotnet/) write exactly this file from their classes, so both sides are held to the same JSON.
const fixture = JSON.parse(await readFile(new URL("./fixtures/typed-request.v3.json", import.meta.url), "utf8")) as TypedRequest;
const copy = (): TypedRequest => structuredClone(fixture);
const problems = (change: (r: TypedRequest) => void): string => {
  const r = copy();
  change(r);
  const parsed = parseTypedRequest(r);
  assert.equal(parsed.ok, false);
  return parsed.ok ? "" : parsed.errors.join(" | ");
};

test("typed graph: the request the C# client sends is read", () => {
  assert.ok(isTyped(fixture));
  const parsed = parseTypedRequest(fixture);
  assert.ok(parsed.ok, JSON.stringify(parsed));
});

test("typed graph: mistakes come back as sentences", () => {
  const list = (r: TypedRequest) => r.graph!.resources;
  assert.match(problems((r) => list(r).push(list(r)[0])), /"support" is used twice/);
  assert.match(problems((r) => list(r).shift()), /"anna" needs "support", which is not in the graph/);
  assert.match(problems((r) => (list(r)[1].needs = [])), /"anna" links to "support", which is not in its "needs"/);
  assert.match(problems((r) => (list(r)[0].needs = ["anna"])), /none can go first: support → anna → support/);
  assert.match(problems((r) => (list(r)[1].spec.password = "x")), /anna\.spec\.password" looks like a secret/);
  assert.match(problems((r) => (r.graph = { resources: [] })), /at least one/);
  assert.match(problems((r) => (r.action = "destroy")), /target\.resources/);
  assert.match(problems((r) => ((r as unknown as Record<string, unknown>).extra = 1)), /"extra"/);
});

test("typed graph: a chain of thousands has waves and no false cycle", () => {
  const chain: TypedResource[] = Array.from({ length: 9_000 }, (_, i) => ({ key: `k${i}`, kind: "x", needs: i ? [`k${i - 1}`] : [], spec: {} }));
  assert.equal(findCycle(chain), undefined);
  assert.equal(typedWaves(chain).get("k8999"), 9_000);
});

test("typed graph: opening a request plays it, groups before users, and it can be destroyed in reverse", () => {
  const events = simulateTyped(fixture, { seed: 2 });
  for (const e of events) assert.ok(parseEvent(JSON.parse(JSON.stringify(e))).ok, JSON.stringify(e));
  const store = new GraphStore();
  store.applyAll(events);
  assert.equal(store.stats.byState.done, 3);
  const at = (event: string, resource: string) => events.find((e) => (e.event === "arrange.item" ? e.key : e.event === "call.started" ? e.resource : "") === resource && e.event === event)!.ts;
  assert.ok(at("call.started", "anna") >= at("arrange.item", "support"));
  assert.deepEqual(runView(events).handed.map((h) => h.handle).sort(), ["anna", "bram", "support"]);

  // "Destroy this run": without a blueprint the order comes from what each resource needed.
  const result = resultFromEvents({ requestId: "r", runId: "run-1", arrangement: { id: "", name: "", revision: 0 } }, undefined, events);
  const plan = planDestroy({ format: "resourcegraph.arrange-request", version: 2, action: "destroy", requestId: "d", target: { runId: "run-1" }, scope: { pipeline: "1" }, environment: "e" }, { arrangements: [], blocks: [] }, () => ({ result }));
  assert.ok(!("errors" in plan));
  if (!("errors" in plan)) assert.deepEqual(plan.waves.map((w) => w.map((r) => r.key).sort()), [["anna", "bram"], ["support"]]);
});

test("typed graph: a destroy request with resources deletes users before their group", () => {
  const request = { ...copy(), action: "destroy", graph: undefined, target: { resources: [{ key: "support", kind: "userGroup", set: { groupId: "g1" } }, { key: "anna", kind: "user", needs: ["support"], set: { userId: "u1" } }] } };
  delete (request as Partial<TypedRequest>).graph;
  const parsed = parseTypedRequest(request);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const plan = typedDestroyPlan((request.target as { resources: never[] }).resources);
  assert.deepEqual(plan.waves.map((w) => w.map((r) => r.key)), [["anna"], ["support"]]);
  assert.equal(simulateDestroy(plan, { failureRate: 0 }).failed, 0);
});

test("typed graph: secrets in a result are dropped when it is read", () => {
  const file = {
    format: "resourcegraph.arrange-result",
    version: 3,
    action: "arrange",
    requestId: "r",
    runId: "run-1",
    status: "failed",
    resources: [
      { key: "support", kind: "userGroup", status: "created", name: "Support-1", externalId: "g1", set: { groupId: "g1", name: "Support-1" } },
      { key: "anna", kind: "user", status: "created", needs: ["support"], name: "user-1", externalId: "u1", set: { userId: "u1", password: "hunter2", pin: "1234" }, secrets: ["password", "pin"] },
      { key: "bram", kind: "user", status: "failed", needs: ["support"], error: "HTTP 500" },
    ],
  };
  const parsed = parseTypedResult(file);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const events = eventsFromTypedResult(parsed.result);
  assert.deepEqual(parsed.result.resources[1].set, { userId: "u1" });
  assert.doesNotMatch(JSON.stringify([parsed.result, events]), /hunter2|1234/);
  const store = new GraphStore();
  store.applyAll(events);
  assert.equal(store.stats.byState.done, 2);
  assert.equal(store.stats.byState.failed, 1);
  assert.match(runView(events).sentence, /^Not ready: bram could not be made/);
  assert.equal(parseTypedResult({ ...file, resources: [{ key: "x" }] }).ok, false);
});
