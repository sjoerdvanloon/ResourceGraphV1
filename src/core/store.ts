// The graph store: folds events into resources, calls and edges, and keeps the counters up to date as it goes.
// Pure TypeScript, no DOM. The view drains `takeChanges()` once per frame and only touches what changed.
import type { ArrangeItem, EdgeKind, GraphEvent, ResourceState, RunAction, RunSource, TestResult } from "./events.ts";
import { IncrementalLayout, type Point } from "./layout.ts";

export interface Attempt {
  start: number;
  end?: number;
  error?: string;
}

export type CallStatus = "running" | "succeeded" | "failed";

export interface CallRecord {
  id: string;
  /** The first (usually the only) resource the call creates. */
  resource?: string;
  /** Every resource the call creates; more than one for a batch call. */
  resources: string[];
  parent?: string;
  label?: string;
  /** What the call does ("createUser"), its group ("Users") and the step that made it (version 2). */
  operation?: string;
  collection?: string;
  step?: string;
  /** The call's own attributes, for grouping ({"caseType": "Complaint"}). */
  attrs?: Record<string, string>;
  /** Set for a call that deletes its resources (a destroy run). */
  action?: "delete";
  status: CallStatus;
  start: number;
  end?: number;
  /** One entry per attempt; a retry closes the previous attempt and opens a new one. */
  attempts: Attempt[];
  error?: string;
}

/** A step of the run (`step.started` / `step.ended`): a named piece of the script that made calls and held steps. */
export interface StepRecord {
  id: string;
  operation?: string;
  collection?: string;
  parent?: string;
  label?: string;
  start: number;
  end?: number;
  status: CallStatus;
  error?: string;
  /** Steps started inside it, in order. */
  steps: string[];
  /** Calls it made directly, in order. */
  calls: string[];
}

export interface ResourceRecord {
  id: string;
  type: string;
  label?: string;
  parent?: string;
  via?: string;
  depth: number;
  discoveredAt: number;
  state: ResourceState;
  /** Set by a `resource.state` event: from then on, calls no longer change the state. */
  explicitState: boolean;
  /** Known only from a call or an edge, not (yet) from `resource.discovered`. */
  placeholder: boolean;
  calls: string[];
  children: string[];
  dependsOn: string[];
  dependedBy: string[];
  firstStart?: number;
  lastEnd?: number;
  /** When its dependencies were done (a version-2 `resource.ready` event). */
  readyAt?: number;
  x: number;
  y: number;
}

export interface EdgeRecord {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
}

export interface Changes {
  addedNodes: string[];
  changedNodes: string[];
  addedEdges: EdgeRecord[];
}

export interface Stats {
  events: number;
  ignored: number;
  resources: number;
  byState: Record<ResourceState, number>;
  byType: Map<string, number>;
  callsStarted: number;
  inFlight: number;
  peakInFlight: number;
  succeeded: number;
  failed: number;
  retries: number;
  edges: number;
  firstTs: number | null;
  lastTs: number | null;
  maxDepth: number;
}

export interface Chain {
  ids: string[];
  /** From the first call of the chain's root (or its discovery) to the end of the chain's last call. */
  durationMs: number;
}

export const UNKNOWN_TYPE = "unknown";

/** What `run.info` events said about the run; later events win. */
export interface RunInfoState {
  name?: string;
  source?: RunSource;
  concurrency?: number;
  arrangement?: string;
  suite?: string;
  revision?: number;
  scope?: string;
  action?: RunAction;
  request?: string;
}

/** An arrange run: a test that used the arranged data (`test.ended`). */
export interface TestRecord {
  test: string;
  got?: string;
  result: TestResult;
  ts: number;
}

export type ItemRecord = Omit<ArrangeItem, "event">;

export class GraphStore {
  /** Tests that reported back after an arrange run, in order. */
  readonly tests: TestRecord[] = [];
  /** An arrange run's settled items by key, with their final names and external ids (`arrange.item`). */
  readonly items = new Map<string, ItemRecord>();
  readonly resources = new Map<string, ResourceRecord>();
  readonly calls = new Map<string, CallRecord>();
  readonly edges = new Map<string, EdgeRecord>();
  readonly steps = new Map<string, StepRecord>();
  /** Every applied event in order, for export and for replaying the run later. */
  readonly log: GraphEvent[] = [];
  info: RunInfoState = {};
  #layout = new IncrementalLayout();
  #stats: Stats = emptyStats();
  #completions: number[] = [];
  #latestEnd: { id: string; ts: number } | null = null;
  #deepest: string | null = null;
  #added: string[] = [];
  #changed = new Set<string>();
  #addedEdges: EdgeRecord[] = [];

  get stats(): Readonly<Stats> {
    return this.#stats;
  }

  clear(): void {
    this.resources.clear();
    this.calls.clear();
    this.edges.clear();
    this.steps.clear();
    this.tests.length = 0;
    this.items.clear();
    this.log.length = 0;
    this.info = {};
    this.#layout.reset();
    this.#stats = emptyStats();
    this.#completions = [];
    this.#latestEnd = null;
    this.#deepest = null;
    this.#added = [];
    this.#changed.clear();
    this.#addedEdges = [];
  }

  applyAll(events: Iterable<GraphEvent>): void {
    for (const event of events) this.apply(event);
  }

  apply(event: GraphEvent): void {
    const s = this.#stats;
    this.log.push(event);
    s.events++;
    s.firstTs = s.firstTs === null ? event.ts : Math.min(s.firstTs, event.ts);
    s.lastTs = s.lastTs === null ? event.ts : Math.max(s.lastTs, event.ts);
    switch (event.event) {
      case "resource.discovered": {
        const existing = this.resources.get(event.id);
        if (existing) {
          if (existing.placeholder) {
            existing.placeholder = false;
            this.#retype(existing, event.type);
            existing.label = event.label ?? existing.label;
            existing.via = event.via ?? existing.via;
            if (event.parent && !existing.parent) {
              this.#ensure(event.parent, event.ts);
              existing.parent = event.parent;
              this.#edge(event.parent, existing.id, "child");
            }
            this.#changed.add(existing.id);
          } else s.ignored++;
          break;
        }
        if (event.parent) this.#ensure(event.parent, event.ts);
        const r = this.#create(event.id, event.type, event.ts, event.parent, false);
        r.label = event.label;
        r.via = event.via;
        if (event.state) this.#setState(r, event.state);
        if (event.parent) this.#edge(event.parent, event.id, "child");
        break;
      }
      case "edge.added": {
        const kind = event.kind ?? "child";
        this.#ensure(event.from, event.ts);
        // A child edge to a resource nobody announced yet places it under `from`.
        this.#ensure(event.to, event.ts, kind === "child" ? event.from : undefined);
        this.#edge(event.from, event.to, kind);
        break;
      }
      case "resource.state": {
        const r = this.#ensure(event.id, event.ts);
        r.explicitState = true;
        this.#setState(r, event.state);
        break;
      }
      case "resource.ready": {
        const r = this.#ensure(event.id, event.ts);
        if (r.readyAt === undefined) r.readyAt = event.ts;
        else s.ignored++;
        break;
      }
      case "run.info": {
        this.info = {
          name: event.name ?? this.info.name,
          source: event.source ?? this.info.source,
          arrangement: event.arrangement ?? this.info.arrangement,
          suite: event.suite ?? this.info.suite,
          revision: event.revision ?? this.info.revision,
          scope: event.scope ?? this.info.scope,
          action: event.action ?? this.info.action,
          request: event.request ?? this.info.request,
          concurrency: event.concurrency ?? this.info.concurrency,
        };
        break;
      }
      case "arrange.item": {
        const { event: _e, ts, ...item } = event;
        void _e;
        this.items.set(item.key, { ...item, ts });
        break;
      }
      case "test.ended":
        this.tests.push({ test: event.test, got: event.got, result: event.result, ts: event.ts });
        break;
      case "step.started": {
        if (this.steps.has(event.step)) {
          s.ignored++;
          break;
        }
        const step: StepRecord = {
          id: event.step,
          operation: event.operation,
          collection: event.collection,
          parent: event.parent,
          label: event.label,
          start: event.ts,
          status: "running",
          steps: [],
          calls: [],
        };
        this.steps.set(step.id, step);
        if (event.parent) this.steps.get(event.parent)?.steps.push(step.id);
        break;
      }
      case "step.ended": {
        const step = this.steps.get(event.step);
        if (!step || step.end !== undefined) {
          s.ignored++;
          break;
        }
        step.end = event.ts;
        step.status = event.error ? "failed" : "succeeded";
        if (event.error) step.error = event.error;
        break;
      }
      case "call.started": {
        if (this.calls.has(event.call)) {
          s.ignored++;
          break;
        }
        const resources = event.resources ?? (event.resource ? [event.resource] : []);
        const call: CallRecord = {
          id: event.call,
          resource: resources[0],
          resources,
          parent: event.parent,
          label: event.label,
          status: "running",
          start: event.ts,
          attempts: [{ start: event.ts }],
        };
        if (event.action === "delete") call.action = "delete";
        if (event.operation) call.operation = event.operation;
        if (event.collection) call.collection = event.collection;
        if (event.attrs) call.attrs = { ...event.attrs };
        if (event.step) {
          call.step = event.step;
          this.steps.get(event.step)?.calls.push(call.id);
        }
        this.calls.set(call.id, call);
        s.callsStarted++;
        s.inFlight++;
        s.peakInFlight = Math.max(s.peakInFlight, s.inFlight);
        if (event.parent) this.#ensure(event.parent, event.ts);
        for (const id of resources) {
          const existed = this.resources.has(id);
          const r = this.#ensure(id, event.ts, event.parent);
          if (!existed && event.parent) this.#edge(event.parent, r.id, "child");
          r.calls.push(call.id);
          r.firstStart = r.firstStart === undefined ? event.ts : Math.min(r.firstStart, event.ts);
          if (!r.explicitState) this.#setState(r, call.action === "delete" ? "deleting" : "in_progress");
          this.#changed.add(r.id);
        }
        break;
      }
      case "call.retried": {
        const call = this.calls.get(event.call);
        if (!call || call.status !== "running") {
          s.ignored++;
          break;
        }
        const last = call.attempts[call.attempts.length - 1];
        if (last.end === undefined) last.end = event.ts;
        last.error = event.error ?? last.error ?? "failed";
        call.attempts.push({ start: event.ts });
        s.retries++;
        for (const id of call.resources) this.#changed.add(id);
        break;
      }
      case "call.succeeded":
      case "call.failed": {
        const call = this.calls.get(event.call);
        if (!call || call.status !== "running") {
          s.ignored++;
          break;
        }
        const ok = event.event === "call.succeeded";
        call.status = ok ? "succeeded" : "failed";
        call.end = event.ts;
        const last = call.attempts[call.attempts.length - 1];
        last.end = event.ts;
        if (!ok) {
          call.error = (event.event === "call.failed" && event.error) || "failed";
          last.error = call.error;
        }
        s.inFlight--;
        if (ok) s.succeeded++;
        else s.failed++;
        this.#completions.push(event.ts);
        for (const id of call.resources) {
          const r = this.resources.get(id);
          if (r) {
            r.lastEnd = r.lastEnd === undefined ? event.ts : Math.max(r.lastEnd, event.ts);
            if (!this.#latestEnd || event.ts >= this.#latestEnd.ts) this.#latestEnd = { id: r.id, ts: event.ts };
            if (!r.explicitState) {
              const calls = r.calls.map((id) => this.calls.get(id));
              if (!calls.some((c) => c?.status === "running")) {
                // A destroy run: the resource's last delete call says whether it is gone.
                const deletes = calls.filter((c) => c?.action === "delete");
                if (deletes.length) this.#setState(r, deletes[deletes.length - 1]?.status === "failed" ? "failed" : "deleted");
                else this.#setState(r, calls.some((c) => c?.status === "failed") ? "failed" : "done");
              }
            }
            this.#changed.add(r.id);
          }
        }
        break;
      }
    }
  }

  /** What changed since the last call; the view applies it to the drawing. */
  takeChanges(): Changes {
    const added = new Set(this.#added);
    const changes: Changes = {
      addedNodes: this.#added,
      changedNodes: [...this.#changed].filter((id) => !added.has(id)),
      addedEdges: this.#addedEdges,
    };
    this.#added = [];
    this.#changed.clear();
    this.#addedEdges = [];
    return changes;
  }

  position(id: string): Point | undefined {
    return this.#layout.get(id);
  }

  /** Calls finished (succeeded or failed) per second over the window that ends at `at` (default: the last event). */
  throughput(at: number | null = this.#stats.lastTs, windowMs = 5000): number {
    if (at === null) return 0;
    const from = at - windowMs;
    // Completions arrive roughly in time order; drop the ones far behind so the array does not grow forever.
    const list = this.#completions;
    let drop = 0;
    while (drop < list.length && list[drop] < from - 60_000) drop++;
    if (drop > 1000) list.splice(0, drop);
    let count = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i];
      if (t > at) continue;
      if (t <= from) break;
      count++;
    }
    return count / (windowMs / 1000);
  }

  /** The critical chain: from the resource whose call finished last, up its parents to the root. */
  criticalChain(): Chain | null {
    if (!this.#latestEnd) return null;
    return this.#chain(this.#latestEnd.id);
  }

  /** The longest chain by depth: from the deepest resource up to its root. */
  longestChain(): Chain | null {
    return this.#deepest ? this.#chain(this.#deepest) : null;
  }

  /** The path from `id` up to its root, root first. */
  pathToRoot(id: string): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    let current: string | undefined = id;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      ids.push(current);
      current = this.resources.get(current)?.parent;
    }
    return ids.reverse();
  }

  #chain(leafId: string): Chain {
    const ids = this.pathToRoot(leafId);
    const root = this.resources.get(ids[0]);
    const leaf = this.resources.get(leafId);
    const start = root?.firstStart ?? root?.discoveredAt ?? 0;
    const end = leaf?.lastEnd ?? leaf?.firstStart ?? leaf?.discoveredAt ?? start;
    return { ids, durationMs: Math.max(0, end - start) };
  }

  #ensure(id: string, ts: number, parent?: string): ResourceRecord {
    const existing = this.resources.get(id);
    if (existing) return existing;
    if (parent && parent !== id) this.#ensure(parent, ts);
    return this.#create(id, UNKNOWN_TYPE, ts, parent && parent !== id ? parent : undefined, true);
  }

  #create(id: string, type: string, ts: number, parent: string | undefined, placeholder: boolean): ResourceRecord {
    const parentRecord = parent ? this.resources.get(parent) : undefined;
    const point = this.#layout.place(id, parentRecord ? parent : undefined);
    const r: ResourceRecord = {
      id,
      type,
      parent: parentRecord ? parent : undefined,
      depth: parentRecord ? parentRecord.depth + 1 : 0,
      discoveredAt: ts,
      state: "pending",
      explicitState: false,
      placeholder,
      calls: [],
      children: [],
      dependsOn: [],
      dependedBy: [],
      x: point.x,
      y: point.y,
    };
    this.resources.set(id, r);
    const s = this.#stats;
    s.resources++;
    s.byState.pending++;
    s.byType.set(type, (s.byType.get(type) ?? 0) + 1);
    if (r.depth > s.maxDepth || this.#deepest === null) {
      s.maxDepth = Math.max(s.maxDepth, r.depth);
      this.#deepest = id;
    }
    this.#added.push(id);
    return r;
  }

  #retype(r: ResourceRecord, type: string): void {
    if (r.type === type) return;
    const byType = this.#stats.byType;
    const old = (byType.get(r.type) ?? 1) - 1;
    if (old > 0) byType.set(r.type, old);
    else byType.delete(r.type);
    byType.set(type, (byType.get(type) ?? 0) + 1);
    r.type = type;
  }

  #setState(r: ResourceRecord, state: ResourceState): void {
    if (r.state === state) return;
    this.#stats.byState[r.state]--;
    this.#stats.byState[state]++;
    r.state = state;
    this.#changed.add(r.id);
  }

  #edge(from: string, to: string, kind: EdgeKind): void {
    const id = `${kind}:${from}->${to}`;
    if (this.edges.has(id)) return;
    const edge: EdgeRecord = { id, from, to, kind };
    this.edges.set(id, edge);
    this.#stats.edges++;
    this.#addedEdges.push(edge);
    const a = this.resources.get(from);
    const b = this.resources.get(to);
    if (kind === "child") a?.children.push(to);
    else {
      a?.dependsOn.push(to);
      b?.dependedBy.push(from);
    }
  }
}

function emptyStats(): Stats {
  return {
    events: 0,
    ignored: 0,
    resources: 0,
    byState: { pending: 0, in_progress: 0, done: 0, failed: 0, deleting: 0, deleted: 0 },
    byType: new Map(),
    callsStarted: 0,
    inFlight: 0,
    peakInFlight: 0,
    succeeded: 0,
    failed: 0,
    retries: 0,
    edges: 0,
    firstTs: null,
    lastTs: null,
    maxDepth: 0,
  };
}
