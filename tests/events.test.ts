import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEvent } from "../src/core/events.ts";
import { parseLiveMessage, parseNdjson, toNdjson } from "../src/core/ndjson.ts";

const now = () => 1000;

test("parseEvent accepts each event kind and drops unknown fields", () => {
  const r = parseEvent({ v: 1, event: "resource.discovered", ts: 5, id: "db", type: "Database", parent: "rg", extra: true }, now);
  assert.deepEqual(r, { ok: true, event: { event: "resource.discovered", ts: 5, id: "db", type: "Database", parent: "rg" } });
  for (const e of [
    { event: "call.started", call: "c1", resource: "db" },
    { event: "call.succeeded", call: "c1" },
    { event: "call.failed", call: "c1", error: "boom" },
    { event: "call.retried", call: "c1", attempt: 2 },
    { event: "edge.added", from: "a", to: "b", kind: "depends" },
    { event: "resource.state", id: "a", state: "done" },
  ])
    assert.equal(parseEvent(e, now).ok, true, e.event);
});

test("parseEvent fills in a missing timestamp, reads ISO dates and turns numeric ids into strings", () => {
  const a = parseEvent({ event: "call.succeeded", call: 7 }, now);
  assert.deepEqual(a, { ok: true, event: { event: "call.succeeded", ts: 1000, call: "7" } });
  const b = parseEvent({ event: "call.succeeded", call: "x", ts: "2026-12-11T10:00:00.000Z" }, now);
  assert.equal(b.ok && b.event.ts, Date.parse("2026-12-11T10:00:00.000Z"));
});

test("parseEvent says what is wrong", () => {
  const cases: [unknown, RegExp][] = [
    [null, /object/],
    [{ event: "nope" }, /"event" must be one of/],
    [{ v: 3, event: "call.succeeded", call: "c" }, /version 3/],
    [{ event: "call.started", call: "c", resources: [] }, /"resources"/],
    [{ event: "call.started", call: "c", resources: ["a", ""] }, /"resources"/],
    [{ event: "run.info", source: "guessed" }, /"source"/],
    [{ event: "run.info", concurrency: 0 }, /"concurrency"/],
    [{ event: "resource.ready" }, /"id" is missing/],
    [{ event: "resource.discovered", id: "a" }, /"type" is missing/],
    [{ event: "resource.state", id: "a", state: "sleeping" }, /"state"/],
    [{ event: "edge.added", from: "a", to: "a" }, /itself/],
    [{ event: "edge.added", from: "a", to: "b", kind: "likes" }, /"kind"/],
    [{ event: "call.retried", call: "c", attempt: 1 }, /"attempt"/],
    [{ event: "call.started", call: "" }, /non-empty/],
    [{ event: "call.started", call: "c", ts: "yesterday" }, /"ts"/],
  ];
  for (const [input, message] of cases) {
    const r = parseEvent(input, now);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, message);
  }
});

test("parseNdjson skips comments and blank lines, reports bad lines by number and sorts by time", () => {
  const text = [
    "# a comment",
    '{"event":"call.started","call":"c2","ts":20}',
    "",
    "not json",
    '{"event":"call.started","call":"c1","ts":10}',
    '{"event":"resource.state","id":"a","state":"odd","ts":5}',
  ].join("\n");
  const log = parseNdjson(text, now);
  assert.deepEqual(log.events.map((e) => e.ts), [10, 20]);
  assert.deepEqual(log.errors.map((e) => e.line), [4, 6]);
});

test("parseNdjson reads a JSON array too, and toNdjson round-trips", () => {
  const log = parseNdjson('[{"event":"call.started","call":"a","ts":2},{"event":"call.succeeded","call":"a","ts":3}]', now);
  assert.equal(log.events.length, 2);
  const again = parseNdjson(toNdjson(log.events), now);
  assert.deepEqual(again.events, log.events);
  assert.match(toNdjson(log.events), /^\{"v":2,"event":"call.started"/);
});

test("version 2: batch calls, resource.ready and run.info are read, and version 1 lines still are", () => {
  const v1 = parseEvent({ v: 1, event: "call.started", call: "c", resource: "a", ts: 1 }, now);
  assert.ok(v1.ok);
  const batch = parseEvent({ v: 2, event: "call.started", call: "c", resources: ["a", 7, "a"], ts: 1 }, now);
  assert.deepEqual(batch.ok && batch.event, { event: "call.started", call: "c", resource: "a", resources: ["a", "7"], ts: 1 });
  const ready = parseEvent({ v: 2, event: "resource.ready", id: "a", ts: 4 }, now);
  assert.deepEqual(ready.ok && ready.event, { event: "resource.ready", id: "a", ts: 4 });
  const info = parseEvent({ event: "run.info", name: "seed", source: "recorded", concurrency: 4, ts: 0 }, now);
  assert.deepEqual(info.ok && info.event, { event: "run.info", name: "seed", source: "recorded", concurrency: 4, ts: 0 });
});

test("version 2: steps, and a call's operation, collection and step", () => {
  const call = parseEvent({ event: "call.started", call: "c", resource: "u1", operation: "createUser", collection: "Users", step: 3, ts: 1 }, now);
  assert.deepEqual(call.ok && call.event, { event: "call.started", call: "c", resource: "u1", operation: "createUser", collection: "Users", step: "3", ts: 1 });
  const started = parseEvent({ event: "step.started", step: "s2", operation: "addMembers", collection: "Groups", parent: "s1", ts: 1 }, now);
  assert.deepEqual(started.ok && started.event, { event: "step.started", step: "s2", operation: "addMembers", collection: "Groups", parent: "s1", ts: 1 });
  const ended = parseEvent({ event: "step.ended", step: "s2", error: "boom", ts: 2 }, now);
  assert.deepEqual(ended.ok && ended.event, { event: "step.ended", step: "s2", error: "boom", ts: 2 });
  const attrs = parseEvent({ event: "call.started", call: "c", attrs: { caseType: "Complaint", priority: 2, urgent: true, empty: "" }, ts: 1 }, now);
  assert.deepEqual(attrs.ok && attrs.event, { event: "call.started", call: "c", attrs: { caseType: "Complaint", priority: "2", urgent: "true" }, ts: 1 });
  assert.equal(parseEvent({ event: "call.started", call: "c", attrs: ["x"], ts: 1 }, now).ok, false);
  assert.equal(parseEvent({ event: "call.started", call: "c", attrs: { nested: { a: 1 } }, ts: 1 }, now).ok, false);
  assert.equal(parseEvent({ event: "step.started", ts: 1 }, now).ok, false);
  assert.equal(parseEvent({ event: "step.started", step: "s1", parent: "s1", ts: 1 }, now).ok, false);
});

test("parseLiveMessage keeps arrival order and reads one event, an array or several lines", () => {
  assert.equal(parseLiveMessage('{"event":"call.started","call":"a"}', now).events.length, 1);
  assert.equal(parseLiveMessage('[{"event":"call.started","call":"a"},{"event":"call.started","call":"b"}]', now).events.length, 2);
  const lines = parseLiveMessage('{"event":"call.started","call":"b","ts":9}\n{"event":"call.started","call":"a","ts":1}', now);
  assert.deepEqual(lines.events.map((e) => e.ts), [9, 1]);
  assert.equal(parseLiveMessage("{oops", now).errors.length, 1);
  assert.deepEqual(parseLiveMessage("  ", now), { events: [], errors: [] });
});
