import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve, type Arrangement, type BlueprintNode } from "../src/core/arrange/blueprint.ts";
import { addNode, allIds, indentNode, moveNode, noteChange, outdentNode, removeNode, treeRows, updateNode, usersOf } from "../src/core/arrange/edit.ts";
import { estimate } from "../src/core/arrange/estimate.ts";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS } from "../src/core/arrange/examples.ts";
import { simulateArrangement } from "../src/core/arrange/simulate.ts";
import { copy } from "../src/core/arrange/store.ts";

const leave = () => copy(EXAMPLE_ARRANGEMENTS.find((a) => a.id === "leave-request-team")!);

test("arrange edit: the tree shows blocks' items under the nodes that use them", () => {
  const rows = treeRows(leave(), EXAMPLE_BLOCKS);
  const members = rows.find((r) => r.node.id === "supportMembers")!;
  assert.equal(members.block?.id, "support-team");
  assert.equal(members.depth, 2);
  assert.equal(rows.find((r) => r.node.id === "support")?.ref?.id, "support-team");
  assert.equal(rows.find((r) => r.node.id === "teams")?.ref, undefined);
  assert.equal(allIds(leave(), EXAMPLE_BLOCKS).length, rows.length);
});

test("arrange edit: add, indent, outdent, move and remove", () => {
  const nodes: BlueprintNode[] = [
    { id: "a", label: "A", kind: "User" },
    { id: "b", label: "B", kind: "Team" },
  ];
  addNode(nodes, { id: "c", label: "C", kind: "Membership" });
  assert.ok(indentNode(nodes, "c"));
  assert.deepEqual(nodes[1].children?.map((n) => n.id), ["c"]);
  assert.equal(indentNode(nodes, "a"), false, "the first item has nothing above it");
  assert.ok(outdentNode(nodes, "c"));
  assert.deepEqual(nodes.map((n) => n.id), ["a", "b", "c"]);
  assert.equal(nodes[1].children, undefined);
  assert.ok(moveNode(nodes, "c", -1));
  assert.deepEqual(nodes.map((n) => n.id), ["a", "c", "b"]);
  assert.ok(addNode(nodes, { id: "d", label: "D", kind: "Actor" }, "b"));
  assert.equal(removeNode(nodes, "b")?.children?.[0].id, "d");
  assert.deepEqual(nodes.map((n) => n.id), ["a", "c"]);
  const n: BlueprintNode = { id: "x", label: "X", batch: 4 };
  updateNode(n, { batch: undefined, count: 3, dependsOn: [] });
  assert.deepEqual(n, { id: "x", label: "X", count: 3 });
});

test("arrange edit: items the arrangement adds under a block reference are its own", () => {
  const a = leave();
  addNode(a.nodes, { id: "extraManagers", label: "More managers", block: "managers-group" }, "users");
  const errors = resolve(a, EXAMPLE_BLOCKS).errors;
  assert.ok(!errors.some((e) => e.includes("nested")), errors.join(" | "));
});

test("arrange edit: the first change after a run raises the revision, later ones join its note", () => {
  const a = leave();
  noteChange(a, 3, "cases batched", "2026-12-11T10:00:00Z");
  assert.equal(a.revision, 4);
  noteChange(a, 3, "users shared per pipeline", "2026-12-11T10:05:00Z");
  assert.equal(a.revision, 4);
  assert.equal(a.changes!.at(-1)!.note, "cases batched; users shared per pipeline");
  noteChange(a, 4, "after another run");
  assert.equal(a.revision, 5);
  assert.deepEqual(usersOf("ten-users", EXAMPLE_ARRANGEMENTS).map((x) => x.id), ["leave-request-team", "damage-report-approval", "permission-matrix"]);
});

test("arrange estimate: from the last run's times, and from typical times without one", () => {
  const a = leave();
  const run = simulateArrangement(a, EXAMPLE_BLOCKS, { seed: 5 });
  const fromRun = estimate(a, EXAMPLE_BLOCKS, run.events)!;
  assert.equal(fromRun.resources, 57);
  assert.equal(fromRun.waves, 3);
  assert.ok(Math.abs(fromRun.totalMs - run.makespanMs) <= run.makespanMs * 0.05, `${fromRun.totalMs} vs ${run.makespanMs}`);
  assert.equal(fromRun.nodes.get("cases")?.calls, 12);
  assert.ok(fromRun.nodes.get("cases")!.fromHistory);
  const typical = estimate(a, EXAMPLE_BLOCKS)!;
  assert.equal(typical.nodes.get("cases")?.fromHistory, false);
  assert.ok(typical.totalMs > 0);
  // Batching the cases shows up in the estimate straight away.
  const batched = copy(a) as Arrangement;
  (batched.nodes[3] as BlueprintNode).batch = 6;
  assert.equal(estimate(batched, EXAMPLE_BLOCKS, run.events)!.nodes.get("cases")?.calls, 2);
  assert.equal(estimate({ ...a, nodes: [{ id: "a", label: "A", kind: "Nope" }] }, EXAMPLE_BLOCKS), undefined);
});
