import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildHandles,
  codeSample,
  decide,
  expand,
  parseArrangeFile,
  patternErrors,
  resolve,
  toArrangeFile,
  type Arrangement,
  type Entity,
} from "../src/core/arrange/blueprint.ts";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS, atRevision, historyPlan } from "../src/core/arrange/examples.ts";
import { emptyEnv, recorded, recordedActions, SimEnvironment, simulateArrangement } from "../src/core/arrange/simulate.ts";
import { parseEvent } from "../src/core/events.ts";
import { GraphStore } from "../src/core/store.ts";

const leave = EXAMPLE_ARRANGEMENTS.find((a) => a.id === "leave-request-team")!;
const arrangement = (nodes: Arrangement["nodes"]): Arrangement => ({ id: "t", name: "T", suite: "S", tests: 1, revision: 1, nodes, updatedAt: "" });

test("arrange: every example resolves without errors, in waves", () => {
  for (const a of EXAMPLE_ARRANGEMENTS) assert.deepEqual(resolve(a, EXAMPLE_BLOCKS).errors, [], a.name);
  const r = resolve(leave, EXAMPLE_BLOCKS);
  assert.equal(r.waves, 3);
  assert.equal(r.byId.get("users")?.wave, 1);
  assert.equal(r.byId.get("supportMembers")?.wave, 2);
  assert.deepEqual(r.byId.get("supportMembers")?.needs, ["support", "users"]);
  assert.equal(r.byId.get("reporter")?.wave, 3);
  assert.equal(r.byId.get("reporter")?.count, 12, "a child without a count follows its parent");
  assert.equal(r.byId.get("cases")?.block, "cases-with-actors");
  assert.equal(r.byId.get("teams")?.kind, undefined, "a grouping node makes nothing");
});

test("arrange: validation names the problem", () => {
  const errors = (nodes: Arrangement["nodes"]) => resolve(arrangement(nodes), EXAMPLE_BLOCKS).errors.join(" | ");
  assert.match(errors([{ id: "a", label: "A", kind: "Usr" }]), /unknown kind "Usr"/);
  assert.match(errors([{ id: "a", label: "A", kind: "User", dependsOn: ["b"] }, { id: "b", label: "B", kind: "User", dependsOn: ["a"] }]), /A cycle: A → B → A|A cycle: B → A → B/);
  assert.match(errors([{ id: "a", label: "A", kind: "User", dependsOn: ["ghost"] }]), /needs "ghost", which is not in this arrangement/);
  assert.match(errors([{ id: "a", label: "A", kind: "User", count: 3, pattern: "user" }]), /same name/);
  assert.match(errors([{ id: "a", label: "A", kind: "User", count: 3, pattern: "user-{x}" }]), /\{x\} is not a placeholder/);
  assert.match(errors([{ id: "a", label: "A", kind: "User", pattern: "user-{n" }]), /braces do not match/);
  assert.match(errors([{ id: "a", label: "A", kind: "User" }, { id: "a", label: "B", kind: "User" }]), /used twice/);
  assert.match(errors([{ id: "a", label: "A", block: "nope" }]), /not in the library/);
  assert.deepEqual(patternErrors("LR-{nnn}", 12), []);
});

test("arrange: expansion names items and matches them to what they belong to", () => {
  const r = resolve(leave, EXAMPLE_BLOCKS);
  const items = expand(r);
  assert.equal(items.length, 57);
  const byKey = new Map(items.map((i) => [i.key, i]));
  assert.equal(byKey.get("users#0")?.name, "user-01");
  assert.equal(byKey.get("users#9")?.name, "user-10");
  assert.equal(byKey.get("cases#2")?.name, "LR-003");
  assert.equal(byKey.get("reporter#2")?.name, "LR-003 reporter");
  assert.deepEqual(byKey.get("reporter#2")?.own, ["cases#2", "users#2"]);
  assert.equal(byKey.get("reporter#2")?.waitFor.length, 22, "per wave: it waits for every case and user");
  assert.equal(byKey.get("supportMembers#1")?.name, "Support member 2");
  // Everything an item waits for comes before it.
  const seen = new Set<string>();
  for (const i of items) {
    for (const w of i.waitFor) assert.ok(seen.has(w), `${i.key} waits for ${w}`);
    seen.add(i.key);
  }
  const each = expand(resolve(arrangement([{ id: "c", label: "C", kind: "Case", count: 3, pattern: "C{n}", children: [{ id: "a", label: "A", kind: "Actor", startEach: true }] }]), []));
  assert.deepEqual(each.find((i) => i.key === "a#1")?.waitFor, ["c#1"]);
});

test("arrange: reuse looks up what the scope has, skips or makes new", () => {
  const r = resolve(leave, EXAMPLE_BLOCKS);
  const items = expand(r);
  const env = new SimEnvironment(emptyEnv(), "Case handling");
  const user = items.find((i) => i.key === "users#0")!;
  assert.equal(decide(r.byId.get("users")!, user, env), "create");
  env.add("suite", "User", "user-01");
  assert.equal(decide(r.byId.get("users")!, user, env), "lookup");
  assert.equal(new SimEnvironment(env.state, "Search").has("suite", "User", "user-01"), false, "another suite has its own");
  const member = items.find((i) => i.key === "supportMembers#0")!;
  env.add("suite", "Membership", member.name);
  assert.equal(decide(r.byId.get("supportMembers")!, member, env), "skip");
  const kase = items.find((i) => i.key === "cases#0")!;
  assert.equal(decide(r.byId.get("cases")!, kase, env), "create", "per test is always made");
});

test("arrange: handles put every node under its name for the tests", () => {
  const r = resolve(leave, EXAMPLE_BLOCKS);
  const entities = new Map<string, Entity>(expand(r).map((i) => [i.key, { id: i.key, name: i.name, kind: i.kind }]));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the handles are dynamic by design
  const env = buildHandles(r, entities) as Record<string, any>;
  assert.equal(env.users.length, 10);
  assert.equal(env.users.reporter.length, 12);
  assert.equal(env.users.reporter[0].name, "LR-001 reporter");
  assert.equal(env.teams.support.name, "Support");
  assert.equal(env.teams.support.members.length, 4);
  assert.equal(env.caseTypes.leaveRequest.name, "Leave request");
  assert.match(codeSample(leave, r.byId.get("reporter")!, "ts"), /env\.users\.reporter\[0\]/);
  assert.match(codeSample(leave, r.byId.get("leaveRequest")!, "cs"), /env\.CaseTypes\.LeaveRequest;/);
});

test("arrange: the simulator makes everything once, then the suite's next run looks it up", () => {
  const env = new SimEnvironment(emptyEnv(), leave.suite);
  const first = simulateArrangement(leave, EXAMPLE_BLOCKS, { env, seed: 3, tests: true });
  assert.equal(first.failed, 0);
  assert.equal([...first.actions.values()].filter((a) => a === "create").length, 57);
  for (const e of first.events) assert.ok(parseEvent(JSON.parse(JSON.stringify(e))).ok, JSON.stringify(e));
  const store = new GraphStore();
  store.applyAll(first.events);
  assert.equal(store.info.arrangement, "leave-request-team");
  assert.equal(store.info.revision, 3);
  assert.equal(store.tests.length, 14);
  assert.equal([...store.steps.values()].find((s) => s.operation === "users")?.label, "Ten users");
  const call = [...store.calls.values()].find((c) => c.resource === "cases#0");
  assert.equal(call?.attrs?.wave, "2");
  assert.equal(call?.attrs?.caseType, "Leave request");

  const second = simulateArrangement(leave, EXAMPLE_BLOCKS, { env, seed: 4 });
  assert.equal(second.actions.get("users#0"), "lookup");
  assert.equal(second.actions.get("supportMembers#0"), "skip");
  assert.equal(second.actions.get("cases#0"), "create");
  assert.ok(second.makespanMs < first.makespanMs, `${second.makespanMs} < ${first.makespanMs}`);

  // A replay with the recorded times and actions gives the same length.
  const rec = recorded(second.events);
  const actions = recordedActions(second.items, rec, second.resolved);
  assert.deepEqual([...actions], [...second.actions]);
  const replay = simulateArrangement(leave, EXAMPLE_BLOCKS, { replay: rec, actions, seed: 4 });
  assert.ok(Math.abs(replay.makespanMs - second.makespanMs) <= second.makespanMs * 0.05, `${replay.makespanMs} vs ${second.makespanMs}`);
});

test("arrange: the file format round-trips and rejects other files", () => {
  const file = toArrangeFile(EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS);
  const parsed = parseArrangeFile(JSON.parse(JSON.stringify(file)));
  assert.ok(parsed.ok);
  if (parsed.ok) {
    assert.equal(parsed.file.arrangements.length, 6);
    assert.equal(parsed.file.blocks.length, 5);
    assert.deepEqual(resolve(parsed.file.arrangements[0], parsed.file.blocks).errors, []);
  }
  assert.equal(parseArrangeFile({ format: "resourcegraph.run" }).ok, false);
  assert.equal(parseArrangeFile({ format: "resourcegraph.arrange", version: 9 }).ok, false);
});

test("arrange: the example history has revisions to mark", () => {
  const plan = historyPlan(10);
  assert.equal(plan.length, 60);
  const revisions = new Set(plan.filter((p) => p.arrangement.id === "leave-request-team").map((p) => p.revision));
  assert.deepEqual([...revisions], [1, 2, 3]);
  assert.equal(atRevision(leave, 1).nodes[0].reuse, "test");
  assert.equal(atRevision(leave, 2).concurrency, 4);
});
