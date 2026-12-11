import assert from "node:assert/strict";
import { test } from "node:test";
import { collapsedId, layeredLayout, type LayeredInputEdge, type LayeredInputNode } from "../src/core/layered.ts";
import { caseManagement } from "../src/core/sim/case-management.ts";
import { Simulation } from "../src/core/sim/engine.ts";
import { SCENARIOS } from "../src/core/sim/scenarios.ts";
import { GraphStore } from "../src/core/store.ts";

function input(store: GraphStore): [LayeredInputNode[], LayeredInputEdge[]] {
  const nodes = [...store.resources.values()].map((r) => ({ id: r.id, kind: r.type, label: r.label ?? r.id, state: r.state }));
  const edges = [...store.edges.values()].map((e) => ({ from: e.from, to: e.to, kind: e.kind }));
  return [nodes, edges];
}

function caseStore(params: Record<string, number> = {}): GraphStore {
  const store = new GraphStore();
  store.applyAll(new Simulation(caseManagement, { seed: 3, failureRate: 0 }, 0, params).runToEnd());
  return store;
}

test("layered: case management reads users → groups and teams → case types → cases, with links as edges", () => {
  const store = caseStore();
  const layout = layeredLayout(...input(store));
  assert.deepEqual(layout.layers, [["User"], ["Group", "Team"], ["CaseType"], ["Case"]]);
  assert.deepEqual(layout.linkKinds.sort(), ["Actor", "Membership", "Permission"]);
  assert.equal(layout.nodes.length, 10 + 3 + 2 + 3 + 12);
  const links = layout.edges.filter((e) => e.kind === "link");
  const linkCount = ["Actor", "Membership", "Permission"].reduce((n, kind) => n + (store.stats.byType.get(kind) ?? 0), 0);
  assert.equal(links.length, linkCount);
  const at = new Map(layout.nodes.map((n) => [n.id, n]));
  for (const e of layout.edges) {
    const a = at.get(e.from);
    const b = at.get(e.to);
    assert.ok(a && b);
    assert.ok(a.layer <= b.layer, "edges run left to right");
    if (e.kind === "link") assert.ok(e.resource && store.resources.has(e.resource));
  }
  // Every case has an edge from its case type, from its reporter, and its two actor links (reporter, handler).
  const caseEdges = layout.edges.filter((e) => e.to === "case-1" || e.from === "case-1");
  assert.equal(caseEdges.filter((e) => e.kind === "link").length, 2);
  assert.ok(caseEdges.length >= 3);
  // Columns move right with the layer.
  const xOf = (kind: string) => Math.min(...layout.nodes.filter((n) => n.kind === kind).map((n) => n.x));
  assert.ok(xOf("User") < xOf("Group") && xOf("Group") < xOf("CaseType") && xOf("CaseType") < xOf("Case"));
});

test("layered: deterministic, no two nodes on one spot, and a tall layer wraps into columns", () => {
  const store = caseStore({ users: 120, casesPerType: 30 });
  const a = layeredLayout(...input(store), { maxPerColumn: 30 });
  const b = layeredLayout(...input(store), { maxPerColumn: 30 });
  assert.deepEqual(a, b);
  const spots = new Set(a.nodes.map((n) => `${n.x},${n.y}`));
  assert.equal(spots.size, a.nodes.length);
  const userColumns = new Set(a.nodes.filter((n) => n.kind === "User").map((n) => n.x));
  assert.equal(userColumns.size, 4, "120 users in columns of at most 30");
});

test("layered: a collapsed kind is one node with a count, and its edges are merged", () => {
  const store = caseStore();
  const layout = layeredLayout(...input(store), { collapsed: new Set(["Case", "User"]) });
  const cases = layout.nodes.find((n) => n.id === collapsedId("Case"));
  assert.equal(cases?.count, 12);
  assert.equal(cases?.label, "Case ×12");
  assert.equal(cases?.states?.done, 12);
  assert.ok(!layout.nodes.some((n) => n.kind === "Case" && n.id !== collapsedId("Case")));
  const usersToCases = layout.edges.find((e) => e.from === collapsedId("User") && e.to === collapsedId("Case"));
  assert.ok(usersToCases && (usersToCases.count ?? 1) > 1);
  const ids = layout.edges.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, "merged edges appear once");
});

test("layered: discovery scenarios layer by the tree, and cycles do not hang it", () => {
  for (const scenario of SCENARIOS.filter((s) => !s.waitForDependencies)) {
    const store = new GraphStore();
    store.applyAll(new Simulation(scenario, { seed: 2, maxNodes: 600 }, 0).runToEnd());
    const layout = layeredLayout(...input(store));
    assert.ok(layout.layers.length >= 2, scenario.id);
    assert.equal(layout.nodes.length, store.stats.resources - countLinks(store, layout.linkKinds), scenario.id);
  }
  const cyclic = layeredLayout(
    [
      { id: "a", kind: "A", label: "a", state: "done" },
      { id: "b", kind: "B", label: "b", state: "done" },
    ],
    [
      { from: "a", to: "b", kind: "depends" },
      { from: "b", to: "a", kind: "depends" },
    ],
  );
  assert.equal(cyclic.nodes.length, 2);
  assert.equal(cyclic.layers.length, 2);
});

function countLinks(store: GraphStore, kinds: string[]): number {
  return kinds.reduce((sum, k) => sum + (store.stats.byType.get(k) ?? 0), 0);
}
