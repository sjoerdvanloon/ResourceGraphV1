import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error a plain script without types
import { directUrl, makeSiteRole, roleUrl } from "../scripts/online-setup.mjs";

test("a role gets Neon's direct address, whichever address was copied", () => {
  const expected = "postgresql://arrange_worker:made-up_password@ep-cool-name-123.c-9.eu-central-1.aws.neon.tech/resourcegraph?sslmode=verify-full";
  for (const host of ["ep-cool-name-123-pooler", "ep-cool-name-123"])
    assert.equal(roleUrl(`postgresql://owner:other@${host}.c-9.eu-central-1.aws.neon.tech/resourcegraph?sslmode=require&channel_binding=require`, "arrange_worker", "made-up_password"), expected);
});

test("a local address stays as it is", () => {
  const local = "postgres://resourcegraph:local@127.0.0.1:55447/resourcegraph";
  assert.equal(directUrl(local), local);
});

test("a role's name and password cannot carry SQL", async () => {
  for (const [password, role] of [["it's-not-a-password-for-sql", "arrange_site"], ["short", "arrange_site"], ["a-fine-password-of-some-length", "x; drop"]])
    await assert.rejects(makeSiteRole("postgres://o:p@127.0.0.1:1/x", password, role), /not allowed/);
});
