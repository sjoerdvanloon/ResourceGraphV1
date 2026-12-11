import assert from "node:assert/strict";
import { test } from "node:test";
import { toNdjson } from "../src/core/ndjson.ts";
import { compareRuns, makeRun, MemoryRunStore, parseRunFile, RUN_FORMAT, RUN_FORMAT_VERSION, toRunFile } from "../src/core/runs.ts";
import { caseManagement } from "../src/core/sim/case-management.ts";
import { Simulation } from "../src/core/sim/engine.ts";

function caseRun(name: string, params: Record<string, number> = {}) {
  const events = new Simulation(caseManagement, { seed: 8, failureRate: 0 }, 1_000, params).runToEnd();
  return makeRun({ name, source: "simulated", events, scenario: "cases", settings: { concurrency: 8, ...params } });
}

test("runs: a run carries a summary, and the store lists, renames and removes", async () => {
  const run = caseRun("  Case   management \n 10 users ");
  assert.equal(run.name, "Case management 10 users");
  assert.equal(run.summary.resources, Object.values(run.summary.kinds).reduce((s, n) => s + n, 0));
  assert.equal(run.summary.kinds.User, 10);
  assert.equal(run.summary.concurrency, 8);
  assert.ok(run.summary.makespanMs > 0);
  const store = new MemoryRunStore();
  const older = makeRun({ name: "older", source: "live", events: run.events, createdAt: "2026-12-01T10:00:00.000Z" });
  await store.put(older);
  await store.put(run);
  const list = await store.list();
  assert.deepEqual(list.map((r) => r.name), ["Case management 10 users", "older"]);
  assert.equal("events" in list[0], false, "the list has no events");
  await store.rename(older.id, "  ");
  assert.equal((await store.get(older.id))?.name, "older", "an empty name keeps the old one");
  await store.rename(older.id, "renamed");
  assert.equal((await store.get(older.id))?.name, "renamed");
  await store.remove(older.id);
  assert.equal((await store.list()).length, 1);
  assert.equal((await store.get(run.id))?.events.length, run.events.length);
});

test("runs: export and import round-trip; a recorder's NDJSON imports as a recorded run", () => {
  const run = caseRun("exported");
  const file = JSON.parse(toRunFile(run));
  assert.equal(file.format, RUN_FORMAT);
  assert.equal(file.version, RUN_FORMAT_VERSION);
  const back = parseRunFile(toRunFile(run), "x.json");
  assert.ok(back.ok);
  assert.notEqual(back.run.id, run.id, "an import gets a new id");
  assert.equal(back.run.name, "exported");
  assert.deepEqual(back.run.summary, run.summary);
  assert.equal(back.run.events.length, run.events.length);

  const ndjson =
    '{"v":2,"event":"run.info","ts":0,"name":"seed 12 Dec","source":"recorded","concurrency":2}\n' +
    toNdjson(run.events.filter((e) => e.event !== "run.info"));
  const recorded = parseRunFile(ndjson, "seed.ndjson");
  assert.ok(recorded.ok);
  assert.equal(recorded.run.name, "seed 12 Dec");
  assert.equal(recorded.run.source, "recorded");
  const plain = parseRunFile(toNdjson(run.events.filter((e) => e.event !== "run.info")), "plain.ndjson");
  assert.ok(plain.ok);
  assert.equal(plain.run.name, "plain.ndjson");
  assert.equal(plain.run.source, "recorded");
});

test("runs: bad files are refused with a reason", () => {
  assert.deepEqual(parseRunFile(""), { ok: false, error: "the file is empty" });
  const wrong = parseRunFile(JSON.stringify({ format: RUN_FORMAT, version: 9, run: { events: [] } }));
  assert.equal(wrong.ok, false);
  assert.match(wrong.ok ? "" : wrong.error, /version 9/);
  assert.equal(parseRunFile("not json at all").ok, false);
});

test("runs: comparing two runs shows the makespan, per-kind changes and the critical path's change", () => {
  const a = caseRun("fast cases", { "latency.Case": 200 });
  const b = caseRun("slow cases", { "latency.Case": 2000 });
  const c = compareRuns(a, b);
  assert.ok(c.makespan[1] > c.makespan[0], "slower cases make a longer run");
  const cases = c.kinds.find((k) => k.kind === "Case");
  assert.ok(cases?.a && cases.b && cases.b.meanMs > cases.a.meanMs * 5);
  assert.equal(c.kinds[0].kind, "Case", "sorted by time on the critical path");
  assert.ok(c.path[1].kinds.some(([kind]) => kind === "Case"), "B's path runs through the cases");
  assert.ok(c.path[0].calls > 0 && c.path[1].calls > 0);
  const same = compareRuns(a, a);
  assert.deepEqual([same.onlyOnA, same.onlyOnB], [[], []]);
});
