import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error a plain script without types
import { workerUrl } from "../scripts/online-setup.mjs";

test("the worker gets Neon's direct address with its own role, whichever address was copied", () => {
  const expected = "postgresql://arrange_worker:made-up_password@ep-cool-name-123.c-9.eu-central-1.aws.neon.tech/resourcegraph?sslmode=verify-full";
  for (const host of ["ep-cool-name-123-pooler", "ep-cool-name-123"])
    assert.equal(workerUrl(`postgresql://owner:other@${host}.c-9.eu-central-1.aws.neon.tech/resourcegraph?sslmode=require&channel_binding=require`, "made-up_password"), expected);
});
