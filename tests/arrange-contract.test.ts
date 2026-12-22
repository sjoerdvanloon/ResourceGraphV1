import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
// @ts-expect-error: a plain .mjs build script without types
import { SCHEMA_FILES, schemaText } from "../scripts/write-schemas.mjs";
import { test } from "node:test";
import { expand, renderName, resolve, runTag, uniqueName } from "../src/core/arrange/blueprint.ts";
import {
  ARRANGE_REQUEST_SCHEMA,
  ARRANGE_RESULT_SCHEMA,
  exampleRequest,
  namingFor,
  parseArrangeRequest,
  parseArrangeResult,
  planRequest,
  resultFromEvents,
  type ArrangeRequest,
} from "../src/core/arrange/contract.ts";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS } from "../src/core/arrange/examples.ts";
import { ARRANGE_OPENAPI } from "../src/core/arrange/openapi.ts";
import { simulateArrangement } from "../src/core/arrange/simulate.ts";
import { parseEvent } from "../src/core/events.ts";
import { GraphStore } from "../src/core/store.ts";

const leave = EXAMPLE_ARRANGEMENTS.find((a) => a.id === "leave-request-team")!;
const stored = { arrangements: EXAMPLE_ARRANGEMENTS, blocks: EXAMPLE_BLOCKS };
const request = (over: Partial<ArrangeRequest> = {}): ArrangeRequest => ({ ...exampleRequest(leave, "482"), requestId: "req-482-case-handling", ...over });

test("contract: names are deterministic per request and unique across runs", () => {
  assert.equal(runTag("req-1"), runTag("req-1"));
  assert.notEqual(runTag("req-1"), runTag("req-2"));
  assert.match(runTag("anything"), /^[0-9a-z]{6}$/);
  const naming = { run: "ab12cd", pipeline: "482" };
  assert.equal(uniqueName("LR-{nnn}", "test", 0, "", naming), "LR-001-ab12cd");
  assert.equal(uniqueName("user-{nn}", "suite", 2, "", naming), "user-03-482");
  assert.equal(uniqueName("{parent} reporter", "test", 0, "LR-001-ab12cd", naming), "LR-001-ab12cd reporter", "made from its parent's unique name");
  assert.equal(uniqueName("case-{run}-{n}", "test", 0, "", naming), "case-ab12cd-1");
  assert.equal(renderName("user-{nn}-{pipeline}", 0), "user-01", "without naming the scope placeholders drop out");

  const resolved = resolve(leave, EXAMPLE_BLOCKS);
  const a = expand(resolved, namingFor(request()));
  const b = expand(resolved, namingFor(request({ requestId: "req-483-case-handling" })));
  assert.deepEqual(expand(resolved, namingFor(request())).map((i) => i.name), a.map((i) => i.name), "the same request gives the same names");
  const perTest = (items: typeof a) => new Set(items.filter((i) => i.node === "cases" || i.node === "reporter").map((i) => i.name));
  for (const name of perTest(a)) assert.ok(!perTest(b).has(name), `${name} is unique to its run`);
  assert.equal(new Set(a.map((i) => i.name)).size, a.length - 0, "every name in a run differs");
});

test("contract: requests are checked like the schema, with sentences", () => {
  assert.ok(parseArrangeRequest(request()).ok);
  const bad = parseArrangeRequest({ ...request(), requestId: "", environment: "has space", scope: {}, options: { concurrency: 0, cleanup: "never" }, callback: { url: "http://x" }, extra: 1 });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    const text = bad.errors.join(" | ");
    for (const part of ["requestId", "environment", "scope.pipeline", "options.concurrency", "options.cleanup", "callback.url", '"extra"']) assert.ok(text.includes(part), `mentions ${part}: ${text}`);
  }
  const secret = parseArrangeRequest({ ...request(), options: { concurrency: 4, apiToken: "x" } as never });
  assert.equal(secret.ok, false);
  if (!secret.ok) assert.match(secret.errors.join(" "), /looks like a secret/);
  assert.equal(parseArrangeRequest({ format: "resourcegraph.arrange" }).ok, false);
  assert.equal(ARRANGE_REQUEST_SCHEMA.required.length, 6);
  assert.ok(ARRANGE_RESULT_SCHEMA.properties.resources);
});

test("contract: public/schemas/ holds the schemas as they are in contract.ts (npm run schemas)", async () => {
  for (const [name, schema] of Object.entries(SCHEMA_FILES as Record<string, object>)) {
    const file = await readFile(new URL(`../public/schemas/${name}`, import.meta.url), "utf8");
    assert.equal(file, schemaText(schema), `public/schemas/${name} is out of date: run npm run schemas`);
  }
});

test("contract: the worker's OpenAPI contract has the operations and answers of its C# source", async () => {
  const source = await readFile(new URL("../dotnet/src/ResourceGraph.Arranging.Worker/Arranging.cs", import.meta.url), "utf8");
  const records = ["ResourceGraph.Arranging/Wire.cs", "ResourceGraph.Arranging.Worker/RunStore.cs"].map((file) => readFileSync(new URL(`../dotnet/src/${file}`, import.meta.url), "utf8")).join("\n");
  const mapped = [...source.matchAll(/group\.Map(Get|Post|Put|Patch|Delete)\("([^"]*)"/g)].map(([, method, path]) => `${method.toLowerCase()} /api/arrange${path && `/${path}`}`);
  const described = Object.entries(ARRANGE_OPENAPI.paths).flatMap(([path, item]) => Object.keys(item).filter((key) => key !== "parameters").map((method) => `${method} ${path}`));
  assert.deepEqual(described.sort(), mapped.sort());

  // The fields of a C# record, as its JSON names them; `?` is a field that can be left out.
  const fields = (record: string) => {
    const list = new RegExp(`record ${record}\\(([^)]*)\\)`).exec(records)![1].split(/,\s*(?![^<]*>)/);
    return list.map((field) => /^(\S+?)(\??) (\w)(\w*)/.exec(field.trim())!).map(([, , optional, first, rest]) => ({ name: first.toLowerCase() + rest, optional: optional === "?" }));
  };
  const { Accepted, RunSummary, Problem } = ARRANGE_OPENAPI.components.schemas;
  for (const [record, schema] of [["WireAccepted", Accepted], ["RunSummary", RunSummary], ["WireProblem", Problem]] as const) {
    assert.deepEqual(Object.keys(schema.properties).sort(), fields(record).map((field) => field.name).sort(), record);
    assert.deepEqual([...schema.required].sort(), fields(record).filter((field) => !field.optional).map((field) => field.name).sort(), `${record}: required`);
  }
  for (const [, name] of JSON.stringify(ARRANGE_OPENAPI).matchAll(/"#\/components\/schemas\/([^"]+)"/g)) assert.ok(name in ARRANGE_OPENAPI.components.schemas, name);
});

test("contract: a plan before anything runs, by reference or inline", () => {
  const plan = planRequest(request(), stored);
  assert.ok(!("errors" in plan));
  if (!("errors" in plan)) {
    assert.equal(plan.items.length, 57);
    assert.match(plan.items.find((i) => i.key === "cases#0")!.name, /^LR-001-[0-9a-z]{6}$/);
  }
  const old = planRequest(request({ arrangement: { ref: { id: leave.id, revision: 1 } } }), stored);
  assert.ok("errors" in old && /revision 3, not 1/.test(old.errors[0]));
  assert.ok("errors" in planRequest(request({ arrangement: { ref: { id: "nope" } } }), stored));
  const inline = planRequest(request({ arrangement: { inline: leave, blocks: EXAMPLE_BLOCKS } }), { arrangements: [], blocks: [] });
  assert.ok(!("errors" in inline));
});

test("contract: the result hands over final names and external ids, from the events", () => {
  const plan = planRequest(request(), stored);
  if ("errors" in plan) throw new Error(plan.errors[0]);
  const run = simulateArrangement(plan.arrangement, EXAMPLE_BLOCKS, { naming: plan.naming, seed: 7 });
  for (const e of run.events) assert.ok(parseEvent(JSON.parse(JSON.stringify(e))).ok, JSON.stringify(e));
  const items = run.events.filter((e) => e.event === "arrange.item");
  assert.equal(items.length, 57);
  const store = new GraphStore();
  store.applyAll(run.events);
  assert.equal(store.items.size, 57);
  const result = resultFromEvents({ requestId: "req-482-case-handling", runId: "run-1", arrangement: plan.arrangement }, plan.resolved, run.events);
  assert.equal(result.status, "ready");
  assert.equal(result.resources.length, 57);
  const reporter = result.resources.find((r) => r.key === "reporter#0")!;
  assert.equal(reporter.handle, "users.reporter");
  assert.equal(reporter.index, 0);
  assert.equal(reporter.action, "created");
  assert.match(reporter.externalId!, /^actor-[0-9a-f]{6}$/);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the handles are dynamic by design
  const handles = result.handles as any;
  assert.equal(handles.users.reporter[0].externalId, reporter.externalId);
  assert.equal(handles.cases[0].name, result.resources.find((r) => r.key === "cases#0")!.name);
  const file = parseArrangeResult(JSON.parse(JSON.stringify({ ...result, events: run.events })));
  assert.ok(file.ok);
  assert.equal(parseArrangeResult({ ...result, status: "done" }).ok, false);
});
