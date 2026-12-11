// The in-page API (`window.resourceGraph`), and `window.ResourceManager` with the old prototype's method names.
// Pure: it only turns calls into version-1 events and hands them to `sink`; main.ts puts it on window.
import { parseEvent, type GraphEvent, type ResourceState, type EdgeKind } from "./events.ts";
import type { GraphStore, ResourceRecord } from "./store.ts";

export interface ApiHost {
  /** Applies checked events to the graph. */
  sink(events: GraphEvent[]): void;
  store: GraphStore;
  clear(): void;
  now(): number;
  /** Starts a built-in scenario with at most `maxNodes` resources; false when the name is unknown. */
  simulate(scenario: string, settings?: Record<string, number>): boolean;
  stopSimulation(): void;
}

export interface EmitResult {
  accepted: number;
  errors: { index: number; error: string }[];
}

export interface ResourceGraphApi {
  readonly formatVersion: 1;
  emit(input: unknown): EmitResult;
  discover(id: string, type: string, options?: { parent?: string; label?: string }): EmitResult;
  start(id: string, options?: { call?: string; label?: string; parent?: string }): string;
  succeed(idOrCall: string): EmitResult;
  fail(idOrCall: string, error?: string): EmitResult;
  retry(idOrCall: string, error?: string): EmitResult;
  edge(from: string, to: string, kind?: EdgeKind): EmitResult;
  state(id: string, state: ResourceState): EmitResult;
  clear(): void;
  simulate(scenario?: string, settings?: Record<string, number>): boolean;
  stop(): void;
  log(): GraphEvent[];
  resources(): ResourceRecord[];
  stats(): Record<string, unknown>;
  help(): string;
}

export const HELP = `resourceGraph: send version-2 events to the graph.
  resourceGraph.emit({event: "resource.discovered", id: "db", type: "Database"})   one event or an array
  resourceGraph.discover("api", "API", {parent: "db"})
  const call = resourceGraph.start("api")      starts a call for a resource, returns the call id
  resourceGraph.retry("api", "timeout")        retries the resource's running call
  resourceGraph.succeed("api") / resourceGraph.fail("api", "500")
  resourceGraph.edge("api", "db", "depends")
  resourceGraph.state("db", "done")            pending | in_progress | done | failed | deleting | deleted
  resourceGraph.simulate("cases", {users: 200, concurrency: 16})   cases | cloud | crawler | packages
  resourceGraph.stop(), resourceGraph.clear(), resourceGraph.log(), resourceGraph.stats()
The old ResourceManager names work too: updateResource, startResourceCreation, completeResourceCreation, ...`;

export function createApi(host: ApiHost): { resourceGraph: ResourceGraphApi; ResourceManager: Record<string, unknown> } {
  /** The running call per resource, for start/succeed/fail by resource id. */
  const current = new Map<string, string>();
  let counter = 0;

  const emit = (input: unknown): EmitResult => {
    const list = Array.isArray(input) ? input : [input];
    const events: GraphEvent[] = [];
    const errors: EmitResult["errors"] = [];
    list.forEach((value, index) => {
      const result = parseEvent(value, host.now);
      if (result.ok) events.push(result.event);
      else errors.push({ index, error: result.error });
    });
    if (events.length) host.sink(events);
    return { accepted: events.length, errors };
  };

  const callOf = (idOrCall: string): string => current.get(idOrCall) ?? idOrCall;
  const finish = (idOrCall: string, event: "call.succeeded" | "call.failed", error?: string): EmitResult => {
    const call = callOf(idOrCall);
    const result = emit(error === undefined ? { event, call } : { event, call, error });
    for (const [resource, running] of current) if (running === call) current.delete(resource);
    return result;
  };

  const resourceGraph: ResourceGraphApi = {
    formatVersion: 1,
    emit,
    discover: (id, type, options = {}) => emit({ event: "resource.discovered", id, type, ...options }),
    start(id, options = {}) {
      const call = options.call ?? `${id}#${++counter}`;
      const result = emit({ event: "call.started", call, resource: id, label: options.label, parent: options.parent });
      if (result.accepted) current.set(id, call);
      return call;
    },
    succeed: (idOrCall) => finish(idOrCall, "call.succeeded"),
    fail: (idOrCall, error = "failed") => finish(idOrCall, "call.failed", error),
    retry: (idOrCall, error) => emit({ event: "call.retried", call: callOf(idOrCall), error }),
    edge: (from, to, kind = "depends") => emit({ event: "edge.added", from, to, kind }),
    state: (id, state) => emit({ event: "resource.state", id, state }),
    clear() {
      current.clear();
      host.clear();
    },
    simulate: (scenario = "cloud", settings) => host.simulate(scenario, settings),
    stop: () => host.stopSimulation(),
    log: () => [...host.store.log],
    resources: () => [...host.store.resources.values()],
    stats() {
      const s = host.store.stats;
      return { ...s, byType: Object.fromEntries(s.byType), throughput: host.store.throughput() };
    },
    help() {
      console.info(HELP);
      return HELP;
    },
  };

  // The prototype's console API (resource_state_vis, public/console-examples.html), kept so its examples still work.
  const ResourceManager = {
    updateResource(resource: { id: string; type?: string; created?: boolean }) {
      if (!host.store.resources.has(resource.id)) resourceGraph.discover(resource.id, resource.type ?? "unknown");
      if (resource.created === true) resourceGraph.state(resource.id, "done");
      return resource;
    },
    startResourceCreation(resource: { id: string; type?: string }) {
      if (!resource?.id || !resource.type) throw new Error("Resource must have id and type");
      if (!host.store.resources.has(resource.id)) resourceGraph.discover(resource.id, resource.type);
      resourceGraph.start(resource.id);
      return resource;
    },
    completeResourceCreation(resourceId: string) {
      if (!host.store.resources.has(resourceId)) throw new Error(`Resource with id ${resourceId} not found`);
      if (current.has(resourceId)) resourceGraph.succeed(resourceId);
      else resourceGraph.state(resourceId, "done");
      return host.store.resources.get(resourceId);
    },
    getAllResources: () => resourceGraph.resources(),
    clearResources: () => resourceGraph.clear(),
    startSimulation: (count = 10) => host.simulate("cloud", { maxNodes: count }),
    stopSimulation: () => host.stopSimulation(),
  };

  return { resourceGraph, ResourceManager };
}
