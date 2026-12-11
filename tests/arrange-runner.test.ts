import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { destroyRequest, exampleRequest, parseArrangeResult, type ArrangeRequest } from "../src/core/arrange/contract.ts";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS } from "../src/core/arrange/examples.ts";
import { runView } from "../src/core/arrange/summary.ts";
import { parseEvent, type GraphEvent } from "../src/core/events.ts";
import { runArrangement, type AdapterItem, type Adapters } from "../recorder/arrange.ts";
// @ts-expect-error: a plain .mjs build script without types
import { buildModule, MODULES } from "../scripts/build-recorder.mjs";

const KINDS = ["User", "Group", "Team", "Membership", "CaseType", "Permission", "Case", "Actor"];
const library = { arrangements: EXAMPLE_ARRANGEMENTS, blocks: EXAMPLE_BLOCKS };
const leave = EXAMPLE_ARRANGEMENTS.find((a) => a.id === "leave-request-team")!;

/** A simulated test API: names are unique per kind (a second create with the same name is refused), ids are counted. */
function simulatedApi(options: { fail?: (item: AdapterItem) => boolean } = {}) {
  const items = new Map<string, { id: string; kind: string; name: string; needs: string[] }>();
  const byName = new Map<string, string>();
  const calls = { create: 0, createMany: 0, find: 0, delete: 0 };
  let next = 0;
  const wait = () => new Promise((r) => setTimeout(r, Math.random() * 3));
  const make = (item: AdapterItem) => {
    if (options.fail?.(item)) throw new Error(`HTTP 500 for ${item.name}`);
    const nameKey = `${item.kind}\n${item.name}`;
    if (byName.has(nameKey)) throw new Error(`HTTP 409: ${item.kind} "${item.name}" already exists`);
    for (const n of item.needs) assert.ok([...items.values()].some((x) => x.id === n.id), `${item.key} needs ${n.name}, which the API does not know`);
    const id = `${item.kind.toLowerCase()}-${++next}`;
    items.set(id, { id, kind: item.kind, name: item.name, needs: item.needs.map((n) => n.id) });
    byName.set(nameKey, id);
    return id;
  };
  const adapters: Adapters = {};
  for (const kind of KINDS)
    adapters[kind] = {
      async create(item) {
        calls.create++;
        await wait();
        return { id: make(item) };
      },
      async createMany(list) {
        calls.createMany++;
        await wait();
        return list.map(make);
      },
      async findByName(name) {
        calls.find++;
        await wait();
        return byName.get(`${kind}\n${name}`);
      },
      async delete(id) {
        calls.delete++;
        await wait();
        const it = items.get(id);
        if (!it) throw new Error(`HTTP 404: ${id}`);
        items.delete(id);
        byName.delete(`${it.kind}\n${it.name}`);
      },
    };
  return { adapters, items, calls };
}

const request = (requestId: string, over: Partial<ArrangeRequest> = {}): ArrangeRequest => ({ ...exampleRequest(leave, "482"), requestId, ...over });

test("runner: arranges a request through the adapters and hands over names and external ids", async () => {
  const api = simulatedApi();
  const lines: string[] = [];
  const run = await runArrangement(request("req-1"), api.adapters, { library, write: (l) => lines.push(l) });
  const { result } = run;
  assert.equal(result.status, "ready", JSON.stringify(result.errors));
  assert.equal(result.resources.length, 57);
  for (const r of result.resources) assert.equal(api.items.get(r.externalId!)?.name, r.name, `${r.key} is in the API under its id`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the handles are dynamic by design
  const handles = result.handles as any;
  assert.equal(api.items.get(handles.users.reporter[0].externalId)?.name, handles.users.reporter[0].name);
  assert.ok(api.calls.createMany > 0, "batched nodes go through createMany");
  // The events are the same format the site reads: every line parses, and the run screen shows it.
  const events = lines.map((l) => JSON.parse(l));
  for (const e of events) assert.ok(parseEvent(e).ok, JSON.stringify(e));
  assert.equal(events.filter((e) => e.event === "arrange.item").length, 57);
  run.testEnded("opens a leave request", "passed", "user-01-482");
  const view = runView(run.events as unknown as GraphEvent[], leave, EXAMPLE_BLOCKS);
  assert.equal(view.ready, true);
  assert.equal(view.handed.length, 57);
  assert.equal(view.tests.length, 1);
  assert.ok(parseArrangeResult(JSON.parse(JSON.stringify({ ...result, events: run.events }))).ok);
  await run.close();
});

test("runner: parallel runs in one pipeline never collide; shared items are looked up and reused", async () => {
  const api = simulatedApi();
  const first = await runArrangement(request("req-a"), api.adapters, { library });
  assert.equal(first.result.status, "ready");
  const [b, c] = await Promise.all([runArrangement(request("req-b"), api.adapters, { library }), runArrangement(request("req-c"), api.adapters, { library })]);
  for (const r of [b, c]) {
    assert.equal(r.result.status, "ready", JSON.stringify(r.result.errors));
    const users = r.result.resources.filter((x) => x.node === "users");
    assert.ok(users.every((u) => u.action === "reused" && u.via === "lookup"), "the suite's users were already there");
    const cases = r.result.resources.filter((x) => x.node === "cases");
    assert.ok(cases.every((x) => x.action === "created"));
  }
  const names = (r: typeof b) => new Set(r.result.resources.filter((x) => x.reuse === "test").map((x) => x.name));
  for (const n of names(b)) assert.ok(!names(c).has(n), `${n} is unique to its run`);
  await Promise.all([first.close(), b.close(), c.close()]);
});

test("runner: teardown deletes what the run made as the blueprint says, never what it reused", async () => {
  const api = simulatedApi();
  const first = await runArrangement(request("req-a"), api.adapters, { library });
  await first.close();
  const before = api.items.size;
  const run = await runArrangement(request("req-b"), api.adapters, { library });
  const made = run.result.resources.filter((r) => r.action === "created");
  const result = await run.teardown();
  assert.equal(result.status, "cleaned-up");
  for (const r of made) assert.equal(api.items.has(r.externalId!), r.cleanup !== "delete", `${r.name} ${r.cleanup}`);
  assert.equal(api.items.size, before + made.filter((r) => r.cleanup !== "delete").length);
  // With cleanup "delete", everything the run made goes.
  const all = await runArrangement(request("req-c", { options: { cleanup: "delete" } }), api.adapters, { library });
  const mine = all.result.resources.filter((r) => r.action === "created").map((r) => r.externalId!);
  await all.teardown();
  assert.ok(mine.every((id) => !api.items.has(id)));
});

test("runner: a destroy request tears down what an earlier run made, deepest first, through the adapters' delete", async () => {
  const api = simulatedApi();
  const lines: string[] = [];
  const first = await runArrangement(request("req-a"), api.adapters, { library });
  await first.close();
  const run = await runArrangement(request("req-b"), api.adapters, { library, runId: "run-b" });
  await run.close();
  const made = run.result.resources.filter((r) => r.action === "created");
  const before = api.items.size;
  const order: string[] = [];
  const adapters: Adapters = {};
  for (const [kind, a] of Object.entries(api.adapters))
    adapters[kind] = {
      ...a,
      async delete(id, item) {
        order.push(kind);
        return a.delete!(id, item);
      },
    };
  const destroy = await runArrangement(destroyRequest("run-b", request("req-b")), adapters, { library, previous: run.result, write: (l) => lines.push(l) });
  assert.equal(destroy.result.action, "destroy");
  assert.equal(destroy.result.status, "destroyed", JSON.stringify(destroy.result.errors));
  assert.equal(destroy.result.resources.filter((r) => r.action === "deleted").length, made.length);
  for (const r of made) assert.ok(!api.items.has(r.externalId!), `${r.name} is gone`);
  assert.equal(api.items.size, before - made.length, "what it reused stays");
  // Deepest first: of the kinds this run made, each goes in one block, actors before cases, cases before case types.
  const rank = ["Actor", "Case", "Permission", "Membership", "CaseType", "Team", "Group", "User"].filter((k) => order.includes(k));
  assert.ok(rank.length >= 2, order.join(","));
  for (let i = 1; i < rank.length; i++) assert.ok(order.lastIndexOf(rank[i - 1]) < order.indexOf(rank[i]), order.join(","));
  const events = lines.map((l) => JSON.parse(l));
  for (const e of events) assert.ok(parseEvent(e).ok, JSON.stringify(e));
  assert.ok(events.some((e) => e.event === "call.started" && e.action === "delete"));
  assert.ok(events.filter((e) => e.event === "resource.discovered").every((e) => e.state === "done"));
  await destroy.close();
  // A kind without delete is named.
  const noDelete: Adapters = { ...api.adapters, Case: { create: api.adapters.Case.create } };
  await assert.rejects(runArrangement(destroyRequest("run-b", request("req-b")), noDelete, { library, previous: run.result }), /No adapter with "delete" for "Case"/);
});

test("runner: a failing call fails its items and what needs them; known items are skipped without a call", async () => {
  const api = simulatedApi({ fail: (i) => i.kind === "CaseType" });
  const run = await runArrangement(request("req-x", { options: { retries: 1 } }), api.adapters, { library });
  assert.equal(run.result.status, "failed");
  const failed = new Set(run.result.resources.filter((r) => r.action === "failed").map((r) => r.node));
  for (const node of ["leaveType", "cases", "reporter", "handler"]) assert.ok(failed.has(node) || !run.result.resources.some((r) => r.node === node), node);
  assert.ok(run.result.errors.some((e) => /HTTP 500/.test(e.message)));
  assert.ok(run.events.some((e) => e.event === "call.retried"));
  await run.close();

  const ok = simulatedApi();
  const one = await runArrangement(request("req-1"), ok.adapters, { library });
  await one.close();
  const finds = ok.calls.find;
  const two = await runArrangement(request("req-2"), ok.adapters, { library, known: one.result.resources });
  const skipped = two.result.resources.filter((r) => r.via === "skip");
  assert.ok(skipped.length > 0 && skipped.every((r) => r.externalId === one.result.resources.find((x) => x.key === r.key)?.externalId));
  assert.ok(ok.calls.find - finds < one.result.resources.length);
  await two.close();
  await assert.rejects(runArrangement({ format: "nope" }, ok.adapters), /Not a valid arrange request/);
  await assert.rejects(runArrangement(request("req-3"), { User: ok.adapters.User }, { library }), /No adapter with "create" for .*"Group"/);
});

test("runner: public/arrange.mjs and its modules are built from the sources (npm run recorder)", async () => {
  for (const [source, built] of Object.entries(MODULES as Record<string, string>)) {
    const file = await readFile(new URL(`../public/${built}`, import.meta.url), "utf8");
    assert.equal(file, await buildModule(source), `public/${built} is out of date: run npm run recorder`);
  }
  const mod = (await import(new URL("../public/arrange.mjs", import.meta.url).href)) as typeof import("../recorder/arrange.ts");
  const api = simulatedApi();
  const run = await mod.runArrangement(request("req-built"), api.adapters, { library });
  assert.equal(run.result.status, "ready");
  await run.close();
});
