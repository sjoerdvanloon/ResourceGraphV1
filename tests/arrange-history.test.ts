import assert from "node:assert/strict";
import { test } from "node:test";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS } from "../src/core/arrange/examples.ts";
import { arrangementOf, arrangementStats, arrangeRun, health, isSimulatedHistory, latestRuns, noSeedAsked, pipelineSeries, seedHistory, shouldSeed } from "../src/core/arrange/history.ts";
import { flakySteps, suggestions, topSentence } from "../src/core/arrange/insights.ts";
import { MemoryArrangeStore, newId } from "../src/core/arrange/store.ts";
import { makeRun, MemoryRunStore, metaOf } from "../src/core/runs.ts";

const runs = seedHistory(EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS, Date.parse("2026-12-11T09:00:00Z")).map(makeRun);
const metas = runs.map(metaOf);

test("arrange history: ten pipelines of every example, tagged and named", () => {
  assert.equal(runs.length, 60);
  assert.equal(arrangementOf(metas[0]), "leave-request-team");
  assert.equal(metas[0].settings?.pipeline, 1);
  assert.match(metas[0].name, /^Leave request, handled by a team · pipeline 1$/);
  assert.equal(arrangementOf({ scenario: "case-management" }), undefined);
  // Runs are a day apart and in the past.
  assert.ok(metas.every((m) => m.createdAt < "2026-12-11T09:00:00Z"));
});

test("arrange history: ?noseed keeps the simulated history away; it is only made on a first visit", () => {
  assert.equal(noSeedAsked(""), false);
  assert.equal(noSeedAsked("?noseed"), true);
  assert.equal(noSeedAsked("?x=1&noseed=1"), true);
  assert.equal(noSeedAsked("?noseed=0"), false);
  assert.equal(noSeedAsked("?noseed=False"), false);
  assert.equal(noSeedAsked("?noseeds"), false);
  assert.equal(shouldSeed([], false, ""), true, "a first visit");
  assert.equal(shouldSeed([], false, "?noseed"), false, "asked not to");
  assert.equal(shouldSeed([], true, ""), false, "made (or turned off) before");
  assert.equal(shouldSeed(metas.slice(0, 1), false, ""), false, "there are arrange runs already");
  // A run of another kind (a loaded log, a typed request without an arrangement id) is no reason to skip it.
  assert.equal(shouldSeed([{ scenario: undefined }, { scenario: "arrange:" }, { scenario: "cases" }], false, ""), true);
});

test("arrange history: the simulated pipeline runs, apart from received and opened ones", () => {
  assert.ok(metas.every(isSimulatedHistory), "the simulated history");
  const leave = EXAMPLE_ARRANGEMENTS.find((a) => a.id === "leave-request-team")!;
  const base = arrangeRun(leave, runs[0].events, 3);
  assert.equal(isSimulatedHistory(base), true, "Arrange now");
  const settings = { ...base.settings };
  delete settings.pipeline;
  assert.equal(isSimulatedHistory({ ...base, settings }), false, "a received request has no pipeline of its own");
  assert.equal(isSimulatedHistory({ ...base, source: "recorded" }), false, "an opened result");
  assert.equal(isSimulatedHistory({ source: "recorded", scenario: undefined }), false, "a loaded log");
  assert.equal(isSimulatedHistory({ source: "simulated", scenario: "destroy:leave-request-team", settings: { pipeline: 3 } }), false, "a destroy run");
  assert.equal(isSimulatedHistory({ source: "simulated", scenario: "arrange:", settings: { concurrency: 8 } }), false, "a typed request");
});

test("arrange history: deleting the simulated runs leaves the others in the store", async () => {
  const store = new MemoryRunStore();
  for (const r of runs.slice(0, 5)) await store.put(r);
  const received = makeRun({ name: "E2E activation", source: "recorded", events: runs[0].events });
  await store.put(received);
  for (const m of (await store.list()).filter(isSimulatedHistory)) await store.remove(m.id);
  assert.deepEqual((await store.list()).map((m) => m.name), ["E2E activation"]);
});

test("arrange history: the table's numbers per arrangement", () => {
  const leave = EXAMPLE_ARRANGEMENTS.find((a) => a.id === "leave-request-team")!;
  const s = arrangementStats(leave, EXAMPLE_BLOCKS, metas);
  assert.equal(s.resources, 57);
  assert.equal(s.reuse, "suite");
  assert.equal(s.last10.length, 10);
  assert.equal(s.health.word, "Healthy");
  // Sharing the users (revision 2) and 8 calls at once (revision 3) made it faster.
  assert.ok(s.last10[9] < s.last10[0], `${s.last10[9]} < ${s.last10[0]}`);
  const search = arrangementStats(EXAMPLE_ARRANGEMENTS.find((a) => a.id === "large-search-set")!, EXAMPLE_BLOCKS, metas);
  assert.equal(search.health.word, "Slow");
  const damage = arrangementStats(EXAMPLE_ARRANGEMENTS.find((a) => a.id === "damage-report-approval")!, EXAMPLE_BLOCKS, metas);
  assert.match(damage.health.word, /^Flaky · \d+ of 10$/);
  assert.equal(health([]).word, "Not run yet");
});

test("arrange history: pipeline totals with markers where a blueprint changed", () => {
  const series = pipelineSeries(EXAMPLE_ARRANGEMENTS, metas);
  assert.equal(series.length, 10);
  assert.deepEqual(series[3].markers, ["users shared"]);
  assert.deepEqual(series[6].markers, ["8 calls at once"]);
  assert.ok(series.every((p) => p.totalMs > 10_000));
});

test("arrange insights: suggestions are replays, biggest saving first", () => {
  const latest = [...latestRuns(metas).values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const recordedRuns = latest.map((m) => ({ arrangement: arrangementOf(m)!, events: runs.find((r) => r.id === m.id)!.events }));
  const list = suggestions(EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS, recordedRuns);
  const kinds = new Set(list.map((s) => s.kind));
  for (const k of ["share", "batch", "startEach", "concurrency", "nightly"] as const) assert.ok(kinds.has(k), `has a ${k} suggestion`);
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].savingMs >= list[i].savingMs);
  assert.ok(list.every((s) => s.savingMs > 0 && s.risk && s.arrangement));
  assert.equal(list[0].kind, "nightly");
  assert.match(topSentence(40_000, list[0]), /^Arranging takes 40 s of every pipeline run\. Make Large search set once a night would save about \d+ s\.$/);
  // Deterministic: the same runs give the same savings.
  assert.deepEqual(suggestions(EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS, recordedRuns).map((s) => s.savingMs), list.map((s) => s.savingMs));
});

test("arrange insights: flaky steps with their most common error", () => {
  const flaky = flakySteps(EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS, runs.map((r) => ({ arrangement: arrangementOf(r)!, events: r.events })));
  const approve = flaky.find((f) => f.node === "permApprove");
  assert.ok(approve, "Managers may approve is flaky");
  assert.equal(approve.label, "Managers may approve");
  assert.ok(approve.rate > 0 && approve.rate <= 1);
  assert.ok(approve.error.length > 0);
});

test("arrange store: examples to start with, ids from names", async () => {
  const store = new MemoryArrangeStore();
  const { arrangements, blocks } = await store.load();
  assert.equal(arrangements.length, 6);
  assert.equal(blocks.length, 5);
  arrangements[0].name = "changed";
  assert.notEqual((await store.load()).arrangements[0].name, "changed", "load returns copies");
  await store.removeArrangement("reporter-only");
  assert.equal((await store.load()).arrangements.length, 5);
  assert.equal(newId("Leave request", ["leave-request"]), "leave-request-2");
  assert.equal(newId("1 user!", []), "a1-user");
});
