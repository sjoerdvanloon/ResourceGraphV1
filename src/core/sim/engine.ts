// The simulator: a discrete-event simulation of many concurrent async calls that discover resources.
// Each discovered resource waits in a queue for a free slot (the concurrency knob), then one call resolves it.
// A call takes a random latency, may fail and be retried, and on success reveals the resource's children,
// which queue for calls of their own. The output is ordinary version-1 events, so a run can be exported and replayed.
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

/** What a scenario asks for: a new resource, or a link to one that is already known. */
export type Spawn =
  | { type: string; label: string; id?: string; data?: Record<string, string | number>; dependsOn?: string[] }
  | { existing: string };

export interface ScenarioContext {
  rng: Rng;
  settings: SimSettings;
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
}

interface Action {
  time: number;
  seq: number;
  call: string;
}

interface Running {
  id: string;
  resource: string;
  attempt: number;
}

export class Simulation {
  readonly scenario: Scenario;
  readonly settings: SimSettings;
  readonly t0: number;
  readonly resources = new Map<string, SimResource>();
  readonly byType = new Map<string, string[]>();
  #rng: Rng;
  #queue: string[] = [];
  #queueHead = 0;
  #heap: Action[] = [];
  #seq = 0;
  #calls = 0;
  #running = new Map<string, Running>();
  #out: GraphEvent[] = [];
  #now = 0;
  #started = false;
  #ids = new Map<string, number>();

  /** `t0` is the timestamp (ms) of simulated time zero; events carry `t0 + simulated ms`. */
  constructor(scenario: Scenario, settings: Partial<SimSettings> = {}, t0 = 0) {
    this.scenario = scenario;
    this.settings = clampSettings({ ...scenario.defaults, ...settings });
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

  /** Runs everything that happens up to simulated time `ms` and returns the events, in order. */
  drainUntil(ms: number): GraphEvent[] {
    if (!this.#started) this.#start();
    while (this.#heap.length && this.#heap[0].time <= ms) {
      const action = popHeap(this.#heap);
      this.#now = Math.max(this.#now, action.time);
      this.#finishAttempt(action.call);
    }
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
    for (const spawn of this.scenario.roots(this.#ctx())) this.#spawn(spawn, undefined, undefined);
    this.#pump();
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
    const sameType = this.byType.get(resource.type);
    if (sameType) sameType.push(id);
    else this.byType.set(resource.type, [id]);
    const event: ResourceDiscovered = { event: "resource.discovered", ts: this.#ts(), id, type: spawn.type, label: spawn.label };
    if (parent) event.parent = parent.id;
    if (via) event.via = via;
    this.#emit(event);
    for (const target of spawn.dependsOn ?? [])
      if (this.resources.has(target) && target !== id)
        this.#emit({ event: "edge.added", ts: this.#ts(), from: id, to: target, kind: "depends" });
    this.#queue.push(id);
  }

  #pump(): void {
    while (this.#running.size < this.settings.concurrency && this.#queueHead < this.#queue.length) {
      const resourceId = this.#queue[this.#queueHead++];
      const resource = this.resources.get(resourceId);
      if (!resource) continue;
      const call: Running = { id: `c${++this.#calls}`, resource: resourceId, attempt: 1 };
      this.#running.set(call.id, call);
      const event: CallStarted = {
        event: "call.started",
        ts: this.#ts(),
        call: call.id,
        resource: resourceId,
        label: this.scenario.callLabel(resource),
      };
      if (resource.parent) event.parent = resource.parent;
      this.#emit(event);
      this.#schedule(call.id, this.#latency(resource));
    }
    // Compact the queue now and then so it does not keep every id ever queued.
    if (this.#queueHead > 4096 && this.#queueHead * 2 > this.#queue.length) {
      this.#queue = this.#queue.slice(this.#queueHead);
      this.#queueHead = 0;
    }
  }

  #latency(resource: SimResource): number {
    const rng = this.#rng;
    const tail = rng() < 0.04 ? 3 + rng() * 3 : 1;
    return Math.max(1, this.settings.latencyMs * this.scenario.latencyFactor(resource) * (0.35 + rng() * 1.3) * tail);
  }

  #schedule(call: string, delay: number): void {
    pushHeap(this.#heap, { time: this.#now + delay, seq: this.#seq++, call });
  }

  #finishAttempt(callId: string): void {
    const call = this.#running.get(callId);
    if (!call) return;
    const resource = this.resources.get(call.resource);
    if (!resource) return;
    const failed = this.#rng() < this.settings.failureRate;
    if (failed && call.attempt <= this.settings.maxRetries) {
      call.attempt++;
      this.#emit({ event: "call.retried", ts: this.#ts(), call: call.id, attempt: call.attempt, error: this.#errorText() });
      // Back off a little longer each time, then try again.
      const backoff = this.settings.latencyMs * 0.25 * 2 ** (call.attempt - 2);
      this.#schedule(call.id, backoff + this.#latency(resource));
      return;
    }
    this.#running.delete(call.id);
    if (failed) {
      this.#emit({ event: "call.failed", ts: this.#ts(), call: call.id, error: this.#errorText() });
    } else {
      this.#emit({ event: "call.succeeded", ts: this.#ts(), call: call.id });
      for (const spawn of this.scenario.children(resource, this.#ctx())) this.#spawn(spawn, resource, call.id);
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
