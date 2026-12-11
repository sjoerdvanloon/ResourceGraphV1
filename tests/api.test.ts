import assert from "node:assert/strict";
import { test } from "node:test";
import { createApi } from "../src/core/api.ts";
import { GraphStore } from "../src/core/store.ts";

function setup() {
  const store = new GraphStore();
  const simulated: [string, Record<string, number> | undefined][] = [];
  let t = 0;
  const { resourceGraph, ResourceManager } = createApi({
    store,
    sink: (events) => store.applyAll(events),
    clear: () => store.clear(),
    now: () => ++t,
    simulate: (name, settings) => {
      simulated.push([name, settings]);
      return name === "cloud";
    },
    stopSimulation: () => undefined,
  });
  return { store, resourceGraph, ResourceManager: ResourceManager as Record<string, (...args: unknown[]) => unknown>, simulated };
}

test("emit checks events and reports the bad ones by index", () => {
  const { store, resourceGraph } = setup();
  const result = resourceGraph.emit([{ event: "resource.discovered", id: "a", type: "T" }, { event: "bogus" }]);
  assert.equal(result.accepted, 1);
  assert.equal(result.errors[0].index, 1);
  assert.equal(store.resources.size, 1);
});

test("the helpers track the running call per resource", () => {
  const { store, resourceGraph } = setup();
  resourceGraph.discover("db", "Database");
  resourceGraph.discover("api", "API", { parent: "db" });
  const call = resourceGraph.start("api");
  assert.equal(store.resources.get("api")?.state, "in_progress");
  resourceGraph.retry("api", "timeout");
  resourceGraph.succeed("api");
  assert.equal(store.calls.get(call)?.status, "succeeded");
  assert.equal(store.calls.get(call)?.attempts.length, 2);
  resourceGraph.start("db");
  resourceGraph.fail("db", "boom");
  assert.equal(store.resources.get("db")?.state, "failed");
  resourceGraph.edge("api", "db");
  assert.deepEqual(store.resources.get("api")?.dependsOn, ["db"]);
  assert.equal(resourceGraph.log().length, 8);
  assert.equal((resourceGraph.stats() as { resources: number }).resources, 2);
});

test("the prototype's ResourceManager calls still work", () => {
  const { store, ResourceManager, simulated } = setup();
  ResourceManager.updateResource({ id: "custom-db-1", type: "Database", created: false });
  assert.equal(store.resources.get("custom-db-1")?.state, "pending");
  ResourceManager.startResourceCreation({ id: "custom-db-1", type: "Database" });
  assert.equal(store.resources.get("custom-db-1")?.state, "in_progress");
  ResourceManager.completeResourceCreation("custom-db-1");
  assert.equal(store.resources.get("custom-db-1")?.state, "done");
  assert.throws(() => ResourceManager.startResourceCreation({ id: "x" }), /id and type/);
  assert.throws(() => ResourceManager.completeResourceCreation("missing"), /not found/);
  assert.equal((ResourceManager.getAllResources() as unknown[]).length, 1);
  ResourceManager.startSimulation(8, 1500, 3000);
  assert.deepEqual(simulated, [["cloud", { maxNodes: 8 }]]);
  ResourceManager.clearResources();
  assert.equal(store.resources.size, 0);
});
