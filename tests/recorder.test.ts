import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRecorder, DependencyFailedError, type Scope } from "../recorder/recorder.ts";
import { parseNdjson } from "../src/core/ndjson.ts";
import { parseRunFile } from "../src/core/runs.ts";
import { GraphStore } from "../src/core/store.ts";
import { buildTimeline } from "../src/core/timing.ts";
// @ts-expect-error: a plain .mjs build script without types
import { buildRecorder } from "../scripts/build-recorder.mjs";

/** A made-up API: every call takes a little while; `failFirst` fails that many times before it works. */
function fakeApi() {
  const created: string[] = [];
  const failures = new Map<string, number>();
  return {
    created,
    failFirst(id: string, times: number) {
      failures.set(id, times);
    },
    async create(id: string, ms = 5): Promise<{ id: string }> {
      await new Promise((resolve) => setTimeout(resolve, ms));
      const left = failures.get(id) ?? 0;
      if (left > 0) {
        failures.set(id, left - 1);
        throw new Error(`503 for ${id}`);
      }
      created.push(id);
      return { id };
    },
  };
}

async function seed(rec: Scope, api: ReturnType<typeof fakeApi>) {
  await rec.step("Users", "createUser", async (s) => {
    await Promise.all(["user-1", "user-2", "user-3"].map((id) => s.create("User", id, () => api.create(id))));
  });
  await rec.step("Groups", "createGroup", async (s) => {
    await s.create("Group", "group-1", () => api.create("group-1"));
    await s.step("Groups", "addMembers", (m) =>
      m.batch("Membership", ["member:user-1>group-1", "member:user-2>group-1"], () => api.create("members"), { dependsOn: ["user-1", "user-2", "group-1"], parent: "group-1" }),
    );
  });
  await rec.create("Case", "case-1", () => api.create("case-1"), { dependsOn: ["group-1", "user-3"], operation: "createCase", collection: "Cases", attrs: { caseType: "Complaint" } });
}

test("recorder: writes version-2 events that Resource Graph reads back as a timed run with steps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rg-recorder-"));
  try {
    const file = join(dir, "seed.ndjson");
    const lines: string[] = [];
    const api = fakeApi();
    const rec = createRecorder({ run: "seed 12 Dec", file, write: (line) => lines.push(line), concurrency: 2 });
    await seed(rec, api);
    await rec.close();

    const text = await readFile(file, "utf8");
    assert.equal(text, lines.join(""), "the file and the write callback get the same lines");
    const { events, errors } = parseNdjson(text);
    assert.deepEqual(errors, []);
    assert.equal(events[0].event, "run.info");
    assert.ok(text.split("\n").filter(Boolean).every((line) => JSON.parse(line).v === 2));

    const store = new GraphStore();
    store.applyAll(events);
    assert.equal(store.info.name, "seed 12 Dec");
    assert.equal(store.info.concurrency, 2);
    assert.equal(store.stats.resources, 7);
    assert.equal(store.stats.callsStarted, 6);
    assert.equal(store.stats.peakInFlight, 2, "the concurrency limit holds");

    // Steps nest, and calls carry their operation, collection and step.
    const steps = [...store.steps.values()];
    assert.deepEqual(steps.map((s) => [s.collection, s.operation, s.parent ?? null]), [
      ["Users", "createUser", null],
      ["Groups", "createGroup", null],
      ["Groups", "addMembers", "s2"],
    ]);
    assert.equal(steps[0].calls.length, 3);
    assert.deepEqual(steps[1].steps, ["s3"]);
    assert.ok(steps.every((s) => s.status === "succeeded" && s.end !== undefined && s.end >= s.start));
    const batch = [...store.calls.values()].find((c) => c.resources.length === 2);
    assert.equal(batch?.operation, "addMembers");
    assert.equal(batch?.step, "s3");
    const caseCall = store.calls.get(store.resources.get("case-1")?.calls[0] ?? "");
    assert.deepEqual([caseCall?.operation, caseCall?.collection, caseCall?.step, caseCall?.attrs], ["createCase", "Cases", undefined, { caseType: "Complaint" }]);

    // Dependencies: the membership batch was ready only after its user and group calls ended.
    const member = store.resources.get("member:user-1>group-1");
    const group = store.resources.get("group-1");
    assert.ok(member?.readyAt !== undefined && group?.lastEnd !== undefined && member.readyAt >= group.lastEnd);
    assert.ok(member?.dependsOn.includes("user-1"));
    assert.equal(member?.parent, "group-1");

    const timeline = buildTimeline(store);
    assert.equal(timeline.tasks.length, 6);
    assert.ok(timeline.makespan > 0);

    const imported = parseRunFile(text, "seed.ndjson");
    assert.ok(imported.ok);
    assert.equal(imported.run.name, "seed 12 Dec");
    assert.equal(imported.run.source, "recorded");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recorder: retries, failures and failed dependencies", async () => {
  const api = fakeApi();
  api.failFirst("flaky", 1);
  api.failFirst("broken", 5);
  const rec = createRecorder({ run: "failures", retries: 1, now: (() => { let t = 0; return () => (t += 1); })() });
  await rec.create("User", "flaky", () => api.create("flaky", 1));
  await assert.rejects(rec.create("Group", "broken", () => api.create("broken", 1)), /503 for broken/);
  await assert.rejects(rec.create("Case", "orphan", () => api.create("orphan", 1), { dependsOn: ["broken"] }), DependencyFailedError);
  await assert.rejects(
    rec.step("Cases", "createCase", async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
  await rec.close();
  assert.ok(!api.created.includes("orphan"), "a resource whose dependency failed gets no call");
  const store = new GraphStore();
  store.applyAll(parseNdjson(rec.events.map((e) => JSON.stringify(e)).join("\n")).events);
  assert.equal(store.stats.retries, 2);
  assert.equal(store.resources.get("flaky")?.state, "done");
  assert.equal(store.resources.get("broken")?.state, "failed");
  assert.equal(store.resources.get("orphan")?.state, "failed");
  assert.equal(store.resources.get("orphan")?.calls.length, 0);
  assert.equal([...store.steps.values()][0].error, "boom");
  assert.throws(() => createRecorder({ run: " " }), /run/);
});

test("recorder: streams to the Live tab as server-sent events, with the backlog and an end marker", async () => {
  const api = fakeApi();
  const rec = createRecorder({ run: "live", serve: { port: 0 }, log: () => undefined });
  const url = await rec.ready;
  assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:\d+\/events$/);
  await rec.create("User", "early", () => api.create("early", 1));

  const preflight = await fetch(url!, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");

  const response = await fetch(url!);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let received = "";
  const reading = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
  })();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await rec.create("User", "late", () => api.create("late", 1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await rec.close();
  await reading;

  const data = received
    .split("\n\n")
    .filter((block) => block.includes("data: ") && !block.includes("event: end"))
    .map((block) => block.slice(block.indexOf("data: ") + 6));
  const events = data.flatMap((d) => {
    const value = JSON.parse(d);
    return Array.isArray(value) ? value : [value];
  });
  assert.equal(events.length, rec.events.length, "the backlog plus the live events are every event once");
  assert.ok(events.some((e) => e.id === "late"));
  assert.match(received, /event: end/);
});

test("recorder: public/recorder.mjs is built from recorder/recorder.ts", async () => {
  const built = await readFile(new URL("../public/recorder.mjs", import.meta.url), "utf8");
  assert.equal(built, await buildRecorder(), "run npm run recorder");
  const mod = (await import(new URL("../public/recorder.mjs", import.meta.url).href)) as typeof import("../recorder/recorder.ts");
  const rec = mod.createRecorder({ run: "built" });
  await rec.create("User", "u1", () => 1);
  await rec.close();
  assert.deepEqual(
    rec.events.map((e) => e.event),
    ["run.info", "resource.discovered", "resource.ready", "call.started", "call.succeeded"],
  );
});
