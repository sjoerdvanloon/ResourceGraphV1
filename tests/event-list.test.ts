import assert from "node:assert/strict";
import { test } from "node:test";
import { countBelow, describeEvent, EventList, type CallInfo } from "../src/core/event-list.ts";
import type { GraphEvent } from "../src/core/events.ts";
import { parseNdjson } from "../src/core/ndjson.ts";
import { Replay } from "../src/core/replay.ts";
import { GraphStore } from "../src/core/store.ts";

// A small teardown: two resources that exist, deleted by a batch call and a call that fails once.
const LOG = parseNdjson(
  [
    { v: 2, ts: 1000, event: "run.info", name: "Teardown", action: "destroy" },
    { v: 2, ts: 1000, event: "step.started", step: "s1", label: "Delete" },
    { v: 2, ts: 1000, event: "resource.discovered", id: "user", type: "User", label: "user-01", state: "done" },
    { v: 2, ts: 1000, event: "resource.discovered", id: "cat", type: "Category", parent: "user", via: "c0", state: "done" },
    { v: 2, ts: 1000, event: "edge.added", from: "cat", to: "user", kind: "depends" },
    { v: 2, ts: 1100, event: "call.started", call: "c1", resources: ["cat", "user"], label: "Delete both", step: "s1", action: "delete" },
    { v: 2, ts: 1300, event: "call.retried", call: "c1", attempt: 2, error: "busy" },
    { v: 2, ts: 1500, event: "call.failed", call: "c1", error: "gone" },
    { v: 2, ts: 1600, event: "step.ended", step: "s1", error: "a call failed" },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n"),
).events;

test("event list: a row has the event's main fields", () => {
  const rows = new EventList();
  rows.sync(LOG);
  const [info, step, user, cat, edge, started, retried, failed, ended] = rows.rows;
  assert.deepEqual([info.label, info.action], ["Teardown", "destroy"]);
  assert.deepEqual([step.step, step.label], ["s1", "Delete"]);
  assert.deepEqual([user.resource, user.label, user.state], ["user", "User user-01", "done"]);
  assert.equal(cat.link, "parent user · via c0");
  assert.deepEqual([edge.resource, edge.link, edge.resources], ["cat", "to user (depends)", ["cat", "user"]]);
  assert.deepEqual([started.call, started.resource, started.resources, started.step, started.action], ["c1", "cat", ["cat", "user"], "s1", "delete"]);
  assert.deepEqual([retried.state, retried.error], ["attempt 2", "busy"]);
  // A result row is about the resources of the call it ends, and does what it does.
  assert.deepEqual([failed.call, failed.resources, failed.action, failed.error], ["c1", ["cat", "user"], "delete", "gone"]);
  assert.equal(ended.error, "a call failed");
  assert.deepEqual(rows.rows.map((r) => r.index), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test("event list: a call without an action creates; a result of an unknown call has no resource", () => {
  const calls = new Map<string, CallInfo>();
  assert.equal(describeEvent({ event: "call.started", ts: 1, call: "c", resource: "r" }, calls).action, "create");
  const orphan = describeEvent({ event: "call.succeeded", ts: 1, call: "nope" }, calls);
  assert.deepEqual([orphan.resource, orphan.resources], [undefined, []]);
});

test("event list: a stream appends rows; another run starts over", () => {
  const log: GraphEvent[] = [];
  const rows = new EventList();
  assert.equal(rows.sync(log), false);
  log.push(...LOG.slice(0, 3));
  assert.equal(rows.sync(log), true);
  const first = rows.rows[0];
  log.push(...LOG.slice(3));
  assert.equal(rows.sync(log), true);
  assert.equal(rows.visible, LOG.length);
  assert.equal(rows.rows[0], first, "rows already built are kept");
  assert.equal(rows.sync(log), false, "nothing new: nothing changed");

  const other = parseNdjson(JSON.stringify({ ts: 5, event: "resource.discovered", id: "x", type: "X" })).events;
  assert.equal(rows.sync(other), true);
  assert.deepEqual([rows.visible, rows.rows.length, rows.rows[0].resource], [1, 1, "x"]);
});

test("event list: Playback shows the events up to its position, going back and forth", () => {
  const store = new GraphStore();
  const replay = new Replay(LOG);
  const rows = new EventList();
  const seek = (ms: number) => {
    const step = replay.seek(replay.start + ms);
    if (step.reset) store.clear();
    store.applyAll(step.events);
    rows.sync(store.log);
  };
  seek(replay.duration);
  assert.equal(rows.visible, LOG.length);
  const built = rows.rows;
  // Back to 200 ms: the five events at the start and the call that started at 100 ms.
  seek(200);
  assert.equal(rows.visible, 6);
  assert.equal(rows.shownCount, 6);
  assert.equal(rows.shownAt(rows.shownCount - 1).type, "call.started", "the current event is the last one shown");
  assert.equal(rows.rows, built, "going back builds nothing again");
  assert.equal(rows.positionOf(7), -1, "an event after the position is not shown");
  seek(500);
  assert.equal(rows.visible, 8);
  assert.equal(rows.shownAt(7).type, "call.failed");
  seek(-1);
  assert.equal(rows.visible, 0);
  assert.equal(rows.shownCount, 0);
});

test("event list: a type filter, with Playback's cut-off and counts", () => {
  const rows = new EventList();
  rows.sync(LOG);
  rows.setTypes(["call.started", "call.failed"]);
  assert.equal(rows.shownCount, 2);
  assert.deepEqual([rows.shownAt(0).index, rows.shownAt(1).index], [5, 7]);
  assert.deepEqual([rows.positionOf(7), rows.positionOf(6)], [1, -1]);
  // Back in Playback: only what was reached counts, for the rows and for the counts per type.
  rows.sync(LOG.slice(0, 6));
  assert.equal(rows.shownCount, 1);
  assert.deepEqual(rows.counts(), [
    { type: "call.started", count: 1 },
    { type: "resource.discovered", count: 2 },
    { type: "edge.added", count: 1 },
    { type: "run.info", count: 1 },
    { type: "step.started", count: 1 },
  ]);
  // New rows of a chosen type join the filter as they arrive.
  rows.sync(LOG);
  assert.equal(rows.shownCount, 2);
  rows.setTypes([]);
  assert.equal(rows.shownCount, LOG.length);
});

test("event list: thousands of events stay cheap to follow", () => {
  const log: GraphEvent[] = [];
  for (let i = 0; i < 20_000; i++) log.push({ event: "call.started", ts: i, call: `c${i}`, resource: `r${i}` }, { event: "call.succeeded", ts: i + 1, call: `c${i}` });
  const rows = new EventList();
  rows.setTypes(["call.succeeded"]);
  const begin = performance.now();
  for (let n = 1000; n <= log.length; n += 1000) rows.sync(log.slice(0, n));
  assert.equal(rows.shownCount, 20_000);
  assert.equal(rows.shownAt(19_999).resource, "r19999");
  assert.ok(performance.now() - begin < 2000);
});

test("event list: countBelow", () => {
  assert.equal(countBelow([], 3), 0);
  assert.equal(countBelow([1, 3, 5], 0), 0);
  assert.equal(countBelow([1, 3, 5], 3), 1);
  assert.equal(countBelow([1, 3, 5], 4), 2);
  assert.equal(countBelow([1, 3, 5], 9), 3);
});
