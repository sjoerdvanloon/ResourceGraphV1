import assert from "node:assert/strict";
import { test } from "node:test";

import { destroyedLabel, eventsAddress, parseWorkerRuns, savedRunId, workerAddress } from "../src/core/arrange/worker.ts";

const ID = "77816eef3c204c648ac6160143a33b77";
const run = { runId: ID, requestId: "req-1", name: "Leave", action: "arrange", status: "ready", environment: "test-03", createdAt: "2026-12-12T09:00:00+00:00", startedAt: "2026-12-12T09:00:01+00:00", endedAt: "2026-12-12T09:00:03.5+00:00", resources: 4, failed: 0 };

test("worker: an address as someone types it", () => {
  assert.equal(workerAddress(" 127.0.0.1:5310/ "), "http://127.0.0.1:5310");
  assert.equal(workerAddress("https://worker.example/api/arrange"), "https://worker.example");
  for (const bad of ["", "ftp://x", "javascript://x", "http://"]) assert.equal(workerAddress(bad), null, bad);
});

test("worker: its list, without entries that make no sense", () => {
  assert.deepEqual(parseWorkerRuns({ runs: [run, null, { ...run, runId: "../x" }, { ...run, status: "odd" }, { ...run, createdAt: "never" }] }), [
    { id: ID, name: "Leave", action: "arrange", status: "ready", environment: "test-03", createdAt: "2026-12-12T09:00:00.000Z", durationMs: 2500, resources: 4 },
  ]);
  const waiting = parseWorkerRuns({ runs: [{ ...run, name: null, status: "queued", startedAt: null, endedAt: null }] })![0];
  assert.equal(waiting.name, "req-1");
  assert.equal(waiting.durationMs, undefined);
  for (const bad of [null, [], { runs: {} }, "x"]) assert.equal(parseWorkerRuns(bad), null);
});

test("worker: a run that a later run destroyed says so", () => {
  const by = ID.replace("7", "0");
  const label = (more: object) => destroyedLabel(parseWorkerRuns({ runs: [{ ...run, ...more }] })![0]);
  assert.equal(label({ stillThere: 0, destroyedBy: by }), "Destroyed");
  assert.equal(label({ stillThere: 3, destroyedBy: by }), "Partly destroyed, 3 left");
  // Nothing destroyed, a worker that does not say, and what makes no sense.
  for (const more of [{ stillThere: 4, destroyedBy: null }, {}, { stillThere: 0 }, { destroyedBy: by }, { stillThere: 0, destroyedBy: "../x" }]) assert.equal(label(more), null, JSON.stringify(more));
  assert.equal(label({ action: "destroy", status: "destroyed", stillThere: 0, destroyedBy: by }), null);
});

test("worker: a run opened twice is kept once", () => {
  assert.equal(savedRunId(eventsAddress("http://127.0.0.1:5310", ID)), `worker-${ID}`);
  assert.equal(savedRunId("http://127.0.0.1:5299/events"), null);
});
