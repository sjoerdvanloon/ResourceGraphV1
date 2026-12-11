// The simulator: a discrete-event simulation of many concurrent async calls that discover resources.
// Each discovered resource waits in a queue for a free slot (the concurrency knob), then one call resolves it.
// A call takes a random latency, may fail and be retried, and on success reveals the resource's children,
// which queue for calls of their own. The output is ordinary events, so a run can be exported and replayed.
// Pure TypeScript, no DOM, no timers: the caller moves the clock with `drainUntil`.
import type { CallStarted, GraphEvent, ResourceDiscovered } from "../events.ts";
import { mulberry32, type Rng } from "../rng.ts";

export interface SimSettings {
  /** Calls in flight at most. */
  concurrency: number;
  /** Typical call latency in milliseconds (each call varies around it, and some types are slower). */
  latencyMs: number;
  /** Chance that one attempt fails, 0..1. */
  failureRate: number;
  /** Retries after a failed attempt before the call gives up. */
  maxRetries: number;
  /** How many children a resource reveals, roughly; each scenario interprets it. */
  fanOut: number;
  /** Stop discovering new resources after this many. */
  maxNodes: number;
  seed: number;
}

export const DEFAULT_SETTINGS: SimSettings = {
  concurrency: 24,
  latencyMs: 300,
  failureRate: 0.04,
  maxRetries: 2,
  fanOut: 5,
  maxNodes: 3000,
  seed: 1,
};

export const SETTING_LIMITS: Record<keyof SimSettings, { min: number; max: number; step: number }> = {
  concurrency: { min: 1, max: 256, step: 1 },
  latencyMs: { min: 10, max: 3000, step: 10 },
  failureRate: { min: 0, max: 0.5, step: 0.01 },
  maxRetries: { min: 0, max: 5, step: 1 },
  fanOut: { min: 1, max: 12, step: 1 },
  maxNodes: { min: 5, max: 20000, step: 50 },
  seed: { min: 1, max: 999999, step: 1 },
};

export function clampSettings(input: Partial<SimSettings>): SimSettings {
  const out = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(SETTING_LIMITS) as (keyof SimSettings)[]) {
    const value = input[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const { min, max } = SETTING_LIMITS[key];
    out[key] = Math.min(max, Math.max(min, value));
  }
  return out;
}

export interface SimResource {
  id: string;
  type: string;
  label: string;
  depth: number;
  parent?: string;
  /** Scenario-owned data, for example the resource group a VM belongs to. */
  data: Record<string, string | number>;
}

/**
 * What a scenario asks for: a new resource, or a link to one that is already known. `parent` (an id) places a root
 * spawn under a known resource in the discovery tree.
 */
export type Spawn =
  | {
      type: string;
      label: string;
      id?: string;
      parent?: string;
      data?: Record<string, string | number>;
      dependsOn?: string[];
      /** Also waits for these, without an edge (a wave barrier). */
      waitFor?: string[];
    }
  | { existing: string };

/** A scenario's own knob, for example how many users to create. */
export interface ScenarioParam {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  /** Groups knobs in the panel. */
  group: "counts" | "latency" | "batch" | "other";
}

/** A batch call costs this much more per extra resource than a single call. */
export const BATCH_OVERHEAD = 0.15;

export interface ScenarioContext {
  rng: Rng;
  settings: SimSettings;
  /** The scenario's own knobs (see `Scenario.params`), clamped. */
  params: Readonly<Record<string, number>>;
  /** Resources discovered so far, by id. */
  resources: ReadonlyMap<string, SimResource>;
  /** Ids of the discovered resources per type, in discovery order. */
  byType: ReadonlyMap<string, readonly string[]>;
  /** New resources that may still be discovered before `maxNodes`. */
  remaining: number;
}

export interface Scenario {
  id: string;
  name: string;
  description: string;
  types: readonly string[];
  /** Knobs this scenario prefers; the rest come from DEFAULT_SETTINGS. */
  defaults: Partial<SimSettings>;
  roots(ctx: ScenarioContext): Spawn[];
  children(parent: SimResource, ctx: ScenarioContext): Spawn[];
  /** How much slower (>1) or faster (<1) a call for this resource is than `latencyMs`. */
  latencyFactor(resource: SimResource): number;
  callLabel(resource: SimResource): string;
  /** Generic knobs the panel shows for this scenario; all of them when left out. */
  knobs?: readonly (keyof SimSettings)[];
  /** The scenario's own knobs. */
  params?: readonly ScenarioParam[];
  /** A resource waits until every resource in its `dependsOn` is created before it gets a slot (a creation script). */
  waitForDependencies?: boolean;
  /** The typical latency in ms of one call for this resource; replaces `latencyMs × latencyFactor`. */
  baseLatency?(resource: SimResource, ctx: ScenarioContext): number;
  /** Latency spread around the base, 0..1 (0.4 is ±40%); the default is a wide spread. */
  jitter?(ctx: ScenarioContext): number;
  /** Every call takes exactly its base latency: no spread, no slow tail (a replay of recorded times). */
  exact?: boolean;
  /** This resource's chance that a call attempt fails, instead of the run's failure rate. */
  failureRate?(resource: SimResource): number | undefined;
  /** Resources of this type created in one call, at most. */
  batchSize?(type: string, ctx: ScenarioContext): number;
  /** The step that creates each type (its collection and operation); `stepFor` falls back to "create <type>". */
  steps?: Readonly<Record<string, StepDef>>;
  /** Attributes the call for this resource carries, for grouping ({"caseType": "Complaint"}). */
  attributes?(resource: SimResource, ctx: ScenarioContext): Record<string, string> | undefined;
}

export interface StepDef {
  collection: string;
  operation: string;
  /** How the step reads in the UI ("Ten users"); arrange runs use the blueprint node's label. */
  label?: string;
}

/** The step a resource type belongs to; the same fallback the steps view uses for logs without steps. */
export function stepFor(scenario: Pick<Scenario, "steps">, type: string): StepDef {
  return scenario.steps?.[type] ?? { collection: type, operation: `create ${type}` };
}

interface SimStep {
  id: string;
  open: number;

  ended: boolean;
}

interface Action {
  time: number;
  seq: number;
  call: string;
}

interface Running {
  id: string;
  resources: string[];
  attempt: number;
}

/** How far down the queue a batch call looks for more resources of its type. */
const BATCH_WINDOW = 2000;

export class Simulation {
  readonly scenario: Scenario;
  readonly settings: SimSettings;
  readonly t0: number;
  readonly params: Readonly<Record<string, number>>;
  readonly resources = new Map<string, SimResource>();
  readonly byType = new Map<string, string[]>();
  #rng: Rng;
  #queue: string[] = [];
  #queueHead = 0;
  /** Queued ids already taken by a batch call further up the queue. */
  #taken = new Set<string>();
  /** Per waiting resource: how many of its dependencies are not created yet. */
  #waiting = new Map<string, number>();
  #dependents = new Map<string, string[]>();
  #created = new Set<string>();
  #lost = new Set<string>();
  #heap: Action[] = [];
  #seq = 0;
  #calls = 0;
  #running = new Map<string, Running>();
  #out: GraphEvent[] = [];
  #now = 0;
  #started = false;
  #ids = new Map<string, number>();
  /** One step per collection and operation, started when its first resource is asked for. */
  #steps = new Map<string, SimStep>();

  /** `t0` is the timestamp (ms) of simulated time zero; events carry `t0 + simulated ms`. */
  constructor(scenario: Scenario, settings: Partial<SimSettings> = {}, t0 = 0, params: Record<string, number> = {}) {
    this.scenario = scenario;
    this.settings = clampSettings({ ...scenario.defaults, ...settings });
    this.params = clampParams(scenario, params);
    this.t0 = t0;
    this.#rng = mulberry32(this.settings.seed);
  }

  /** Simulated milliseconds since the start. */
  get now(): number {
    return this.#now;
  }

  get inFlight(): number {
    return this.#running.size;
  }

  get queued(): number {
    return this.#queue.length - this.#queueHead;
  }

  get done(): boolean {
    return this.#started && this.#heap.length === 0 && this.#running.size === 0 && this.queued === 0;
  }

  /** Resources waiting for their dependencies. */
  get waiting(): number {
    return this.#waiting.size;
  }

  /** Runs everything that happens up to simulated time `ms` and returns the events, in order. */
  drainUntil(ms: number): GraphEvent[] {
    if (!this.#started) this.#start();
    while (this.#heap.length && this.#heap[0].time <= ms) {
      const action = popHeap(this.#heap);
      this.#now = Math.max(this.#now, action.time);
      this.#finishAttempt(action.call);
    }
    if (this.done) this.#endSteps();
    this.#now = Math.max(this.#now, ms);
    const out = this.#out;
    this.#out = [];
    return out;
  }

  /** Runs the whole simulation at once (tests and the instant mode). `limit` guards against a scenario that never ends. */
  runToEnd(limit = 1_000_000): GraphEvent[] {
    const all: GraphEvent[] = [];
    let guard = 0;
    while (!this.done && guard++ < limit) {
      if (!this.#started) {
        all.push(...this.drainUntil(0));
        continue;
      }
      const next = this.#heap[0];
      if (!next) break;
      all.push(...this.drainUntil(next.time));
    }
    return all;
  }

  #ctx(): ScenarioContext {
    return {
      rng: this.#rng,
      settings: this.settings,
      params: this.params,
      resources: this.resources,
      byType: this.byType,
      remaining: Math.max(0, this.settings.maxNodes - this.resources.size),
    };
  }

  #emit(event: GraphEvent): void {
    this.#out.push(event);
  }

  #ts(): number {
    return this.t0 + Math.round(this.#now);
  }

  #start(): void {
    this.#started = true;
    this.#emit({
      event: "run.info",
      ts: this.#ts(),
      name: this.scenario.name,
      source: "simulated",
      concurrency: this.settings.concurrency,
    });
    for (const spawn of this.scenario.roots(this.#ctx())) {
      const parent = "existing" in spawn || !spawn.parent ? undefined : this.resources.get(spawn.parent);
      this.#spawn(spawn, parent, undefined);
    }
    this.#pump();
  }

  #stepKey(type: string): string {
    const def = stepFor(this.scenario, type);
    return `${def.collection}\u0000${def.operation}`;
  }

  /** A resource of this type is asked for: its step starts if it has not yet. */
  #openStep(type: string): void {
    const key = this.#stepKey(type);
    let step = this.#steps.get(key);
    if (!step) {
      const def = stepFor(this.scenario, type);
      step = { id: `s${this.#steps.size + 1}`, open: 0, ended: false };
      this.#steps.set(key, step);
      this.#emit({ event: "step.started", ts: this.#ts(), step: step.id, operation: def.operation, collection: def.collection, ...(def.label ? { label: def.label } : {}) });
    }
    step.open++;
  }

  /**
   * A resource of this type is created, failed or lost. A creation script plans everything up front, so its step ends
   * when nothing of it is left; in a discovery scenario more may come, so steps end with the run.
   */
  #closeStep(type: string): void {
    const step = this.#steps.get(this.#stepKey(type));
    if (!step) return;
    step.open = Math.max(0, step.open - 1);

    if (step.open === 0 && this.scenario.waitForDependencies && !step.ended) {
      step.ended = true;
      this.#emit({ event: "step.ended", ts: this.#ts(), step: step.id });
    }
  }

  #endSteps(): void {
    for (const step of this.#steps.values())
      if (!step.ended) {
        step.ended = true;
        this.#emit({ event: "step.ended", ts: this.#ts(), step: step.id });
      }
  }

  #uniqueId(base: string): string {
    if (!this.resources.has(base) && !this.#ids.has(base)) {
      this.#ids.set(base, 1);
      return base;
    }
    let n = (this.#ids.get(base) ?? 1) + 1;
    while (this.resources.has(`${base}-${n}`)) n++;
    this.#ids.set(base, n);
    return `${base}-${n}`;
  }

  #spawn(spawn: Spawn, parent: SimResource | undefined, via: string | undefined): void {
    if ("existing" in spawn) {
      if (parent && this.resources.has(spawn.existing) && spawn.existing !== parent.id)
        this.#emit({ event: "edge.added", ts: this.#ts(), from: parent.id, to: spawn.existing, kind: "depends" });
      return;
    }
    if (this.resources.size >= this.settings.maxNodes) return;
    const id = this.#uniqueId(spawn.id ?? slug(spawn.label));
    const resource: SimResource = {
      id,
      type: spawn.type,
      label: spawn.label,
      depth: parent ? parent.depth + 1 : 0,
      parent: parent?.id,
      data: { ...(parent?.data ?? {}), ...(spawn.data ?? {}) },
    };
    this.resources.set(id, resource);
    this.#openStep(resource.type);
    const sameType = this.byType.get(resource.type);
    if (sameType) sameType.push(id);
    else this.byType.set(resource.type, [id]);
    const event: ResourceDiscovered = { event: "resource.discovered", ts: this.#ts(), id, type: spawn.type, label: spawn.label };
    if (parent) event.parent = parent.id;
    if (via) event.via = via;
    this.#emit(event);
    const deps = new Set<string>();
    for (const target of spawn.dependsOn ?? [])
      if (this.resources.has(target) && target !== id && !deps.has(target)) {
        deps.add(target);
        this.#emit({ event: "edge.added", ts: this.#ts(), from: id, to: target, kind: "depends" });
      }
    // Waits that are not drawn: a whole wave the resource waits for, without an edge to every item in it.
    for (const target of spawn.waitFor ?? []) if (this.resources.has(target) && target !== id) deps.add(target);
    if (!this.scenario.waitForDependencies) {
      this.#queue.push(id);
      return;
    }
    if ([...deps].some((d) => this.#lost.has(d))) {
      this.#lose(id);
      return;
    }
    const open = [...deps].filter((d) => !this.#created.has(d));
    if (open.length === 0) {
      this.#ready(id);
      return;
    }
    this.#waiting.set(id, open.length);
    for (const d of open) {
      const list = this.#dependents.get(d);
      if (list) list.push(id);
      else this.#dependents.set(d, [id]);
    }
  }

  /** Every dependency is created: the resource queues for a slot. */
  #ready(id: string): void {
    this.#waiting.delete(id);
    this.#emit({ event: "resource.ready", ts: this.#ts(), id });
    this.#queue.push(id);
  }

  /** A dependency failed, so this resource can never be created; neither can what waits on it. */
  #lose(id: string): void {
    if (this.#lost.has(id)) return;
    this.#lost.add(id);
    this.#waiting.delete(id);
    this.#emit({ event: "resource.state", ts: this.#ts(), id, state: "failed" });
    const lost = this.resources.get(id);
    if (lost) this.#closeStep(lost.type);
    for (const next of this.#dependents.get(id) ?? []) this.#lose(next);
    this.#dependents.delete(id);
  }

  #settled(id: string, ok: boolean): void {
    if (!this.scenario.waitForDependencies) return;
    if (!ok) {
      this.#lost.add(id);
      for (const next of this.#dependents.get(id) ?? []) this.#lose(next);
      this.#dependents.delete(id);
      return;
    }
    this.#created.add(id);
    for (const next of this.#dependents.get(id) ?? []) {
      const left = this.#waiting.get(next);
      if (left === undefined) continue;
      if (left <= 1) this.#ready(next);
      else this.#waiting.set(next, left - 1);
    }
    this.#dependents.delete(id);
  }

  #take(): string | undefined {
    while (this.#queueHead < this.#queue.length) {
      const id = this.#queue[this.#queueHead++];
      if (this.#taken.delete(id)) continue;
      if (this.resources.has(id)) return id;
    }
    return undefined;
  }

  /** More queued resources of `type` for a batch call, in queue order. */
  #batchMates(type: string, wanted: number): string[] {
    const mates: string[] = [];
    const end = Math.min(this.#queue.length, this.#queueHead + BATCH_WINDOW);
    for (let i = this.#queueHead; i < end && mates.length < wanted; i++) {
      const id = this.#queue[i];
      if (this.#taken.has(id) || this.resources.get(id)?.type !== type) continue;
      this.#taken.add(id);
      mates.push(id);
    }
    return mates;
  }

  #pump(): void {
    while (this.#running.size < this.settings.concurrency) {
      const resourceId = this.#take();
      if (resourceId === undefined) break;
      const resource = this.resources.get(resourceId) as SimResource;
      const size = Math.max(1, Math.floor(this.scenario.batchSize?.(resource.type, this.#ctx()) ?? 1));
      const ids = size > 1 ? [resourceId, ...this.#batchMates(resource.type, size - 1)] : [resourceId];
      const call: Running = { id: `c${++this.#calls}`, resources: ids, attempt: 1 };
      this.#running.set(call.id, call);
      const label = this.scenario.callLabel(resource);
      const event: CallStarted = {
        event: "call.started",
        ts: this.#ts(),
        call: call.id,
        resource: resourceId,
        label: ids.length > 1 ? `${label} (batch of ${ids.length})` : label,
      };
      if (ids.length > 1) event.resources = ids;
      if (resource.parent) event.parent = resource.parent;
      const def = stepFor(this.scenario, resource.type);
      event.operation = def.operation;
      event.collection = def.collection;
      const step = this.#steps.get(this.#stepKey(resource.type));
      if (step) event.step = step.id;
      const attrs = this.scenario.attributes?.(resource, this.#ctx());
      if (attrs && Object.keys(attrs).length) event.attrs = attrs;
      this.#emit(event);
      this.#schedule(call.id, this.#latency(resource, ids.length));
    }
    // Compact the queue now and then so it does not keep every id ever queued.
    if (this.#queueHead > 4096 && this.#queueHead * 2 > this.#queue.length) {
      this.#queue = this.#queue.slice(this.#queueHead);
      this.#queueHead = 0;
    }
  }

  #base(resource: SimResource): number {
    const own = this.scenario.baseLatency?.(resource, this.#ctx());
    return own ?? this.settings.latencyMs * this.scenario.latencyFactor(resource);
  }

  #latency(resource: SimResource, batch = 1): number {
    const rng = this.#rng;
    if (this.scenario.exact) return Math.max(1, this.#base(resource) * (1 + BATCH_OVERHEAD * (batch - 1)));
    const tail = rng() < 0.04 ? 3 + rng() * 3 : 1;
    const jitter = this.scenario.jitter?.(this.#ctx());
    const spread = jitter === undefined ? 0.35 + rng() * 1.3 : Math.max(0.05, 1 + jitter * (2 * rng() - 1));
    return Math.max(1, this.#base(resource) * spread * tail * (1 + BATCH_OVERHEAD * (batch - 1)));
  }

  #schedule(call: string, delay: number): void {
    pushHeap(this.#heap, { time: this.#now + delay, seq: this.#seq++, call });
  }

  #finishAttempt(callId: string): void {
    const call = this.#running.get(callId);
    if (!call) return;
    const resource = this.resources.get(call.resources[0]);
    if (!resource) return;
    const rate = this.scenario.failureRate?.(resource) ?? this.settings.failureRate;
    const failed = this.#rng() < rate;
    if (failed && call.attempt <= this.settings.maxRetries) {
      call.attempt++;
      this.#emit({ event: "call.retried", ts: this.#ts(), call: call.id, attempt: call.attempt, error: this.#errorText() });
      // Back off a little longer each time, then try again.
      const unit = this.scenario.baseLatency ? this.#base(resource) : this.settings.latencyMs;
      const backoff = unit * 0.25 * 2 ** (call.attempt - 2);
      this.#schedule(call.id, backoff + this.#latency(resource, call.resources.length));
      return;
    }
    this.#running.delete(call.id);
    if (failed) {
      this.#emit({ event: "call.failed", ts: this.#ts(), call: call.id, error: this.#errorText() });
      for (const id of call.resources) this.#settled(id, false);
    } else {
      this.#emit({ event: "call.succeeded", ts: this.#ts(), call: call.id });
      for (const id of call.resources) {
        this.#settled(id, true);
        const created = this.resources.get(id);
        if (created) for (const spawn of this.scenario.children(created, this.#ctx())) this.#spawn(spawn, created, call.id);
      }
    }
    for (const id of call.resources) {
      const settled = this.resources.get(id);
      if (settled) this.#closeStep(settled.type);
    }
    this.#pump();
  }

  #errorText(): string {
    const r = this.#rng();
    if (r < 0.45) return "timeout";
    if (r < 0.75) return "503 Service Unavailable";
    if (r < 0.9) return "429 Too Many Requests";
    return "connection reset";
  }
}

/** The scenario's own knobs: its defaults, overridden by `input` within each knob's range. */
export function clampParams(scenario: Scenario, input: Record<string, number> = {}): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of scenario.params ?? []) {
    const value = input[p.key];
    out[p.key] = typeof value === "number" && Number.isFinite(value) ? Math.min(p.max, Math.max(p.min, value)) : p.value;
  }
  return out;
}

export function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9/._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "resource"
  );
}

function pushHeap(heap: Action[], item: Action): void {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (!before(heap[i], heap[p])) break;
    [heap[i], heap[p]] = [heap[p], heap[i]];
    i = p;
  }
}

function popHeap(heap: Action[]): Action {
  const top = heap[0];
  const last = heap.pop() as Action;
  if (heap.length) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && before(heap[l], heap[m])) m = l;
      if (r < heap.length && before(heap[r], heap[m])) m = r;
      if (m === i) break;
      [heap[i], heap[m]] = [heap[m], heap[i]];
      i = m;
    }
  }
  return top;
}

function before(a: Action, b: Action): boolean {
  return a.time < b.time || (a.time === b.time && a.seq < b.seq);
}
