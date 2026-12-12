import assert from "node:assert/strict";
import { test } from "node:test";

import { parseRunsHash, runsHash } from "../src/core/arrange/address.ts";

const STREAM = "http://127.0.0.1:5310/api/arrange/77816eef3c204c648ac6160143a33b77/events";
const read = (hash: string) => parseRunsHash(hash.slice("#runs/".length));

test("address: a live view keeps its stream, so a reload still has it", () => {
  assert.deepEqual(read(runsHash("live", STREAM)), { run: "live", stream: STREAM });
  assert.equal(runsHash("live"), "#runs/live");
  assert.deepEqual(read("#runs/live"), { run: "live", stream: undefined });
});

test("address: a link whose stream was unescaped on the way", () => {
  assert.deepEqual(read(`#runs/live/${STREAM}`), { run: "live", stream: STREAM });
});

test("address: a saved run, the list, and a broken address", () => {
  assert.equal(runsHash(null, STREAM), "#runs");
  assert.equal(runsHash("a b", STREAM), "#runs/a%20b");
  assert.deepEqual(read("#runs/a%20b"), { run: "a b", stream: undefined });
  assert.deepEqual(parseRunsHash(""), { run: undefined, stream: undefined });
  assert.deepEqual(read("#runs/live/%E0%A4%A"), {});
});
