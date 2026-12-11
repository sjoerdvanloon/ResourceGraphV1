import assert from "node:assert/strict";
import { test } from "node:test";
import type { GraphEvent } from "../src/core/events.ts";
import { IncrementalLayout } from "../src/core/layout.ts";
import { Replay } from "../src/core/replay.ts";

test("the layout places every node once and is the same for the same order", () => {
  const build = () => {
    const layout = new IncrementalLayout();
    layout.place("root");
    for (let i = 0; i < 50; i++) layout.place(`a${i}`, "root");
    for (let i = 0; i < 500; i++) layout.place(`b${i}`, `a${i % 50}`);
    return layout;
  };
  const one = build();
  const two = build();
  assert.equal(one.size, 551);
  for (const id of ["root", "a7", "b499"]) assert.deepEqual(one.get(id), two.get(id));
  const first = one.place("a7", "b3");
  assert.deepEqual(first, two.get("a7"), "placing again keeps the first position");
});

test("children land near their parent and roots spread out", () => {
  const layout = new IncrementalLayout();
  const root = layout.place("r");
  const child = layout.place("c", "r");
  const grandchild = layout.place("g", "c");
  const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
  assert.ok(dist(root, child) > 0);
  assert.ok(dist(child, grandchild) < dist(root, child), "deeper levels are more compact");
  const otherRoot = layout.place("r2");
  assert.ok(dist(root, otherRoot) > dist(root, child) * 2);
  const orphan = layout.place("o", "unknown-parent");
  assert.ok(Number.isFinite(orphan.x) && Number.isFinite(orphan.y));
});

test("no two of many siblings share a spot", () => {
  const layout = new IncrementalLayout();
  layout.place("r");
  layout.place("p", "r");
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const p = layout.place(`s${i}`, "p");
    const key = `${p.x.toFixed(3)},${p.y.toFixed(3)}`;
    assert.ok(!seen.has(key), `sibling ${i} overlaps`);
    seen.add(key);
  }
});

const events: GraphEvent[] = [10, 20, 30, 40].map((ts, i) => ({ event: "call.started", ts, call: `c${i}` }));

test("replay plays forward at a speed and resets when scrubbing back", () => {
  const replay = new Replay(events);
  assert.equal(replay.duration, 30);
  assert.deepEqual(replay.seek(25), { reset: false, events: events.slice(0, 2) });
  assert.deepEqual(replay.advance(5, 2), { reset: false, events: [events[2]] });
  assert.equal(replay.time, 35);
  const back = replay.seek(15);
  assert.equal(back.reset, true);
  assert.deepEqual(back.events, [events[0]]);
  assert.equal(replay.applied, 1);
  assert.deepEqual(replay.seek(1000).events, events.slice(1));
  assert.equal(replay.finished, true);
  assert.equal(replay.time, 40);
  const rewound = replay.rewind();
  assert.deepEqual(rewound, { reset: true, events: [] });
  assert.equal(replay.applied, 0);
});

test("an empty replay does nothing", () => {
  const replay = new Replay([]);
  assert.equal(replay.duration, 0);
  assert.deepEqual(replay.advance(100, 10).events, []);
  assert.equal(replay.finished, true);
});
