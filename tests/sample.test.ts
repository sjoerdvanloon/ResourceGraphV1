import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseNdjson } from "../src/core/ndjson.ts";
import { sampleLog } from "../src/core/sample.ts";
import { GraphStore } from "../src/core/store.ts";

const committed = readFileSync(new URL("../public/examples/sample.ndjson", import.meta.url), "utf8");

test("the committed sample log is what `npm run sample` makes", () => {
  assert.equal(committed, sampleLog(), "run `npm run sample` and commit the result");
});

test("the sample log reads without errors and shows retries, failures and dependencies", () => {
  const { events, errors } = parseNdjson(committed);
  assert.deepEqual(errors, []);
  const store = new GraphStore();
  store.applyAll(events);
  assert.equal(store.stats.ignored, 0);
  assert.ok(store.stats.resources >= 300);
  assert.ok(store.stats.retries > 0);
  assert.ok(store.stats.failed > 0);
  assert.ok([...store.edges.values()].some((e) => e.kind === "depends"));
});
