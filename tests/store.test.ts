import assert from "node:assert/strict";
import { test } from "node:test";
import type { GraphEvent } from "../src/core/events.ts";
import { GraphStore } from "../src/core/store.ts";

const run = (events: GraphEvent[]) => {
  const store = new GraphStore();
  store.applyAll(events);
  return store;
};

test("a call takes a resource from pending through in progress to done", () => {
  const store = new GraphStore();
  store.apply({ event: "resource.discovered", ts: 0, id: "db", type: "Database" });
  assert.equal(store.resources.get("db")?.state, "pending");
  store.apply({ event: "call.started", ts: 10, call: "c1", resource: "db" });
  assert.equal(store.resources.get("db")?.state, "in_progress");
  assert.equal(store.stats.inFlight, 1);
  store.apply({ event: "call.succeeded", ts: 60, call: "c1" });
  const db = store.resources.get("db");
  assert.equal(db?.state, "done");
  assert.equal(db?.firstStart, 10);
  assert.equal(db?.lastEnd, 60);
  assert.deepEqual(store.stats.byState, { pending: 0, in_progress: 0, done: 1, failed: 0, deleting: 0, deleted: 0 });
  assert.equal(store.stats.inFlight, 0);
  assert.equal(store.stats.succeeded, 1);
});

test("retries are recorded per attempt and a final failure marks the resource failed", () => {
  const store = run([
    { event: "resource.discovered", ts: 0, id: "api", type: "API" },
    { event: "call.started", ts: 0, call: "c", resource: "api" },
    { event: "call.retried", ts: 100, call: "c", attempt: 2, error: "timeout" },
    { event: "call.retried", ts: 250, call: "c", attempt: 3 },
    { event: "call.failed", ts: 400, call: "c", error: "503" },
  ]);
  const call = store.calls.get("c");
  assert.equal(call?.status, "failed");
  assert.deepEqual(call?.attempts, [
    { start: 0, end: 100, error: "timeout" },
    { start: 100, end: 250, error: "failed" },
    { start: 250, end: 400, error: "503" },
  ]);
  assert.equal(store.stats.retries, 2);
  assert.equal(store.stats.failed, 1);
  assert.equal(store.resources.get("api")?.state, "failed");
});

test("a resource stays in progress while any of its calls runs", () => {
  const store = run([
    { event: "call.started", ts: 0, call: "a", resource: "r" },
    { event: "call.started", ts: 0, call: "b", resource: "r" },
    { event: "call.succeeded", ts: 5, call: "a" },
  ]);
  assert.equal(store.resources.get("r")?.state, "in_progress");
  store.apply({ event: "call.succeeded", ts: 9, call: "b" });
  assert.equal(store.resources.get("r")?.state, "done");
});

test("calls and edges for unknown resources create placeholders, filled in by a later discovery", () => {
  const store = run([
    { event: "call.started", ts: 0, call: "c", resource: "child", parent: "root" },
    { event: "edge.added", ts: 1, from: "child", to: "other", kind: "depends" },
  ]);
  assert.equal(store.resources.size, 3);
  assert.equal(store.resources.get("child")?.placeholder, true);
  assert.equal(store.resources.get("child")?.parent, "root");
  assert.equal(store.resources.get("child")?.depth, 1);
  assert.deepEqual(store.resources.get("child")?.dependsOn, ["other"]);
  assert.deepEqual(store.resources.get("other")?.dependedBy, ["child"]);
  store.apply({ event: "resource.discovered", ts: 2, id: "child", type: "Page", label: "Child page" });
  const child = store.resources.get("child");
  assert.equal(child?.placeholder, false);
  assert.equal(child?.type, "Page");
  assert.equal(store.stats.byType.get("Page"), 1);
  assert.equal(store.stats.byType.get("unknown"), 2);
});

test("an explicit state wins over what calls would say", () => {
  const store = run([
    { event: "resource.discovered", ts: 0, id: "x", type: "T" },
    { event: "resource.state", ts: 1, id: "x", state: "failed" },
    { event: "call.started", ts: 2, call: "c", resource: "x" },
    { event: "call.succeeded", ts: 3, call: "c" },
  ]);
  assert.equal(store.resources.get("x")?.state, "failed");
});

test("duplicates and events for unknown calls are counted as ignored, not applied", () => {
  const store = run([
    { event: "resource.discovered", ts: 0, id: "x", type: "T" },
    { event: "resource.discovered", ts: 0, id: "x", type: "T" },
    { event: "call.succeeded", ts: 1, call: "nope" },
    { event: "edge.added", ts: 2, from: "x", to: "y" },
    { event: "edge.added", ts: 3, from: "x", to: "y" },
  ]);
  assert.equal(store.stats.ignored, 2);
  assert.equal(store.stats.edges, 1);
  assert.equal(store.stats.resources, 2);
});

test("takeChanges hands over new nodes, changed nodes and new edges once", () => {
  const store = new GraphStore();
  store.applyAll([
    { event: "resource.discovered", ts: 0, id: "a", type: "T" },
    { event: "resource.discovered", ts: 0, id: "b", type: "T", parent: "a" },
  ]);
  const first = store.takeChanges();
  assert.deepEqual(first.addedNodes, ["a", "b"]);
  assert.deepEqual(first.changedNodes, []);
  assert.deepEqual(first.addedEdges.map((e) => e.id), ["child:a->b"]);
  store.apply({ event: "call.started", ts: 1, call: "c", resource: "b" });
  assert.deepEqual(store.takeChanges(), { addedNodes: [], changedNodes: ["b"], addedEdges: [] });
  assert.deepEqual(store.takeChanges(), { addedNodes: [], changedNodes: [], addedEdges: [] });
});

test("throughput counts finished calls per second in the window", () => {
  const events: GraphEvent[] = [];
  for (let i = 0; i < 20; i++) {
    events.push({ event: "call.started", ts: i * 500, call: `c${i}` });
    events.push({ event: "call.succeeded", ts: i * 500 + 100, call: `c${i}` });
  }
  const store = run(events);
  // The last 5 s (ending at 9600) hold the completions at 5100, 5600, ... 9600: ten of them.
  assert.equal(store.throughput(), 2);
  assert.equal(store.throughput(100_000), 0);
});

test("the critical chain ends at the resource whose call finished last; the longest chain at the deepest", () => {
  const store = run([
    { event: "resource.discovered", ts: 0, id: "root", type: "T" },
    { event: "call.started", ts: 0, call: "c0", resource: "root" },
    { event: "call.succeeded", ts: 100, call: "c0" },
    { event: "resource.discovered", ts: 100, id: "a", type: "T", parent: "root" },
    { event: "resource.discovered", ts: 100, id: "b", type: "T", parent: "root" },
    { event: "resource.discovered", ts: 100, id: "a1", type: "T", parent: "a" },
    { event: "resource.discovered", ts: 100, id: "a11", type: "T", parent: "a1" },
    { event: "call.started", ts: 100, call: "cb", resource: "b" },
    { event: "call.succeeded", ts: 900, call: "cb" },
  ]);
  assert.deepEqual(store.criticalChain(), { ids: ["root", "b"], durationMs: 900 });
  assert.deepEqual(store.longestChain()?.ids, ["root", "a", "a1", "a11"]);
  assert.equal(store.stats.maxDepth, 3);
});

test("positions are fixed at discovery and children sit near their parent", () => {
  const store = new GraphStore();
  store.apply({ event: "resource.discovered", ts: 0, id: "root", type: "T" });
  for (let i = 0; i < 30; i++) store.apply({ event: "resource.discovered", ts: 0, id: `c${i}`, type: "T", parent: "root" });
  const before = { ...store.position("c3") };
  for (let i = 0; i < 300; i++) store.apply({ event: "resource.discovered", ts: 0, id: `g${i}`, type: "T", parent: `c${i % 30}` });
  assert.deepEqual(store.position("c3"), before);
  assert.deepEqual({ x: store.resources.get("c3")?.x, y: store.resources.get("c3")?.y }, before);
});

test("clear empties everything", () => {
  const store = run([{ event: "resource.discovered", ts: 0, id: "a", type: "T" }]);
  store.clear();
  assert.equal(store.resources.size, 0);
  assert.equal(store.log.length, 0);
  assert.equal(store.stats.resources, 0);
  assert.equal(store.criticalChain(), null);
});
