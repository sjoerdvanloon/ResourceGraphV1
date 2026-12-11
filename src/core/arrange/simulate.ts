// Arranging against the simulated test API: a blueprint becomes a scenario for the discrete-event engine (one step per
// node, the items' dependencies, batches, lookups for what the environment already has), so an arrange run is an
// ordinary run with steps that every other view can show. The same code replays a recorded run with a change, which is
// how Insights works out its suggestions.
import type { GraphEvent, TestResult } from "../events.ts";
import { mulberry32 } from "../rng.ts";
import { Simulation, type Scenario, type SimResource, type StepDef } from "../sim/engine.ts";
import {
  buildHandles,
  CASE_KINDS,
  decide,
  expand,
  LOOKUP_MS,
  resolve,
  type Action,
  type Arrangement,
  type Block,
  type Entity,
  type Existing,
  type KindDef,
  type PlannedItem,
  type Resolved,
  type Reuse,
} from "./blueprint.ts";

/** What the simulated test environment holds: per pipeline, and per suite, the items earlier arrange runs kept. */
export interface EnvState {
  pipeline: number;
  /** "pipeline" or "suite:<name>" → "Kind|name" entries. */
  items: Record<string, string[]>;
}

export function emptyEnv(): EnvState {
  return { pipeline: 1, items: {} };
}

/** The simulated environment as seen by one suite. */
export class SimEnvironment implements Existing {
  readonly state: EnvState;
  readonly suite: string;

  constructor(state: EnvState, suite: string) {
    this.state = state;
    this.suite = suite;
  }

  #key(scope: Exclude<Reuse, "test">): string {
    return scope === "pipeline" ? "pipeline" : `suite:${this.suite}`;
  }

  has(scope: Exclude<Reuse, "test">, kind: string, name: string): boolean {
    return (this.state.items[this.#key(scope)] ?? []).includes(`${kind}|${name}`);
  }

  add(scope: Exclude<Reuse, "test">, kind: string, name: string): void {
    const list = (this.state.items[this.#key(scope)] ??= []);
    const entry = `${kind}|${name}`;
    if (!list.includes(entry)) list.push(entry);
  }

  /** A new pipeline gets a fresh test environment. */
  newPipeline(): void {
    this.state.pipeline++;
    this.state.items = {};
  }
}

export interface ArrangeSimOptions {
  seed?: number;
  concurrency?: number;
  failureRate?: number;
  retries?: number;
  env?: SimEnvironment;
  kinds?: readonly KindDef[];
  /** Replay: each item's recorded call time by key. */
  durations?: ReadonlyMap<string, number>;
  /** Each node's typical call time from history. */
  nodeLatency?: ReadonlyMap<string, number>;
  /** Forces what happens to each item (a replay of a recorded run). */
  actions?: ReadonlyMap<string, Action>;
  /** Report believable tests at the end. */
  tests?: boolean;
  /** Name of the run. */
  name?: string;
  t0?: number;
}

export interface ArrangeSimResult {
  resolved: Resolved;
  items: PlannedItem[];
  actions: Map<string, Action>;
  events: GraphEvent[];
  entities: Map<string, Entity>;
  handles: Record<string, unknown>;
  makespanMs: number;
  failed: number;
}

export function kindDef(kinds: readonly KindDef[], kind: string): KindDef {
  return kinds.find((k) => k.kind === kind) ?? { kind, collection: kind, operation: `create${kind}`, latencyMs: 300 };
}

/** Arranges `arrangement` against the simulated API, instantly; the environment remembers what is kept. */
export function simulateArrangement(arrangement: Arrangement, blocks: readonly Block[], options: ArrangeSimOptions = {}): ArrangeSimResult {
  const kinds = options.kinds ?? CASE_KINDS;
  const resolved = resolve(arrangement, blocks, kinds);
  if (resolved.errors.length) throw new Error(resolved.errors[0]);
  const items = expand(resolved);
  const env = options.env ?? new SimEnvironment(emptyEnv(), arrangement.suite);
  const actions = new Map<string, Action>();
  for (const item of items) actions.set(item.key, options.actions?.get(item.key) ?? decide(resolved.byId.get(item.node)!, item, env));
  const itemByKey = new Map(items.map((i) => [i.key, i]));
  const made = items.filter((i) => actions.get(i.key) !== "skip");
  const madeKeys = new Set(made.map((i) => i.key));

  const steps: Record<string, StepDef> = {};
  for (const n of resolved.nodes) if (n.kind) steps[n.id] = { collection: kindDef(kinds, n.kind).collection, operation: n.id, label: n.label };
  const replay = !!options.durations;
  const scenario: Scenario = {
    id: `arrange:${arrangement.id}`,
    name: options.name ?? arrangement.name,
    description: arrangement.description ?? "",
    types: resolved.nodes.filter((n) => n.kind).map((n) => n.id),
    defaults: {},
    waitForDependencies: true,
    steps,
    roots: () =>
      made.map((i) => ({
        type: i.node,
        id: i.key,
        label: i.name,
        dependsOn: i.waitFor.filter((k) => madeKeys.has(k)),
        data: { action: actions.get(i.key)!, name: i.name, kind: i.kind },
      })),
    children: () => [],
    latencyFactor: () => 1,
    jitter: () => 0.35,
    exact: replay,
    baseLatency: (r: SimResource) => {
      const recorded = options.durations?.get(r.id);
      if (recorded !== undefined) return recorded;
      if (r.data.action === "lookup") return LOOKUP_MS;
      return options.nodeLatency?.get(r.type) ?? kindDef(kinds, String(r.data.kind)).latencyMs;
    },
    batchSize: (type: string) => resolved.byId.get(type)?.batch ?? 1,
    callLabel: (r: SimResource) => `${r.data.action === "lookup" ? "find" : kindDef(kinds, String(r.data.kind)).operation} ${r.label}`,
    attributes: (r: SimResource) => {
      const n = resolved.byId.get(r.type)!;
      return { node: n.id, wave: String(n.wave), action: String(r.data.action), kind: String(r.data.kind), ...n.attrs };
    },
  };
  const sim = new Simulation(
    scenario,
    {
      concurrency: options.concurrency ?? arrangement.concurrency ?? 8,
      failureRate: options.failureRate ?? 0,
      maxRetries: options.retries ?? 2,
      seed: options.seed ?? 1,
      maxNodes: 20_000,
      latencyMs: 300,
    },
    options.t0 ?? 0,
  );
  const events = sim.runToEnd();
  const info = events.find((e) => e.event === "run.info");
  if (info && info.event === "run.info") Object.assign(info, { arrangement: arrangement.id, suite: arrangement.suite, revision: arrangement.revision, scope: "suite" });

  // What was made: every item whose call succeeded (or that was there already).
  const done = new Set<string>();
  const callResources = new Map<string, string[]>();
  let failed = 0;
  let end = options.t0 ?? 0;
  for (const e of events) {
    end = Math.max(end, e.ts);
    if (e.event === "call.started") callResources.set(e.call, e.resources ?? (e.resource ? [e.resource] : []));
    else if (e.event === "call.succeeded") for (const k of callResources.get(e.call) ?? []) done.add(k);
    else if (e.event === "call.failed") failed++;
  }
  const rng = mulberry32((options.seed ?? 1) * 7919 + 17);
  const entities = new Map<string, Entity>();
  for (const item of items) {
    const action = actions.get(item.key)!;
    if (action === "skip" || done.has(item.key)) {
      const id = `${item.kind.toLowerCase()}-${Math.floor(rng() * 0xffffff).toString(16).padStart(6, "0")}`;
      entities.set(item.key, { id, name: item.name, kind: item.kind });
      const node = resolved.byId.get(item.node)!;
      if (action === "create" && node.reuse !== "test" && node.cleanup === "keep") env.add(node.reuse, item.kind, item.name);
    }
  }
  const handles = buildHandles(resolved, entities);
  if (options.tests && !replay) events.push(...testEvents(arrangement, resolved, items, entities, failed > 0, options.seed ?? 1, end));
  void itemByKey;
  return { resolved, items, actions, events, entities, handles, makespanMs: end - (options.t0 ?? 0), failed };
}

const TEST_TEMPLATES = [
  "opens a {subject}",
  "assigns to the team",
  "a manager approves",
  "the reporter cannot approve",
  "closes the case",
  "adds a comment",
  "changes the priority",
  "reopens a closed case",
  "finds it by reporter",
  "exports the case list",
  "hands over to another handler",
  "sends a reminder",
  "attaches a document",
  "withdraws the {subject}",
  "shows only allowed case types",
  "hides other teams' cases",
  "counts open cases",
  "sorts by date",
  "filters by status",
  "keeps the audit trail",
  "rejects an empty title",
  "limits the reporter's view",
];

/** Believable tests for a simulated run: names from the arrangement, what each got, and a result. */
export function testEvents(
  arrangement: Arrangement,
  resolved: Resolved,
  items: readonly PlannedItem[],
  entities: ReadonlyMap<string, Entity>,
  arrangeFailed: boolean,
  seed: number,
  ts: number,
): GraphEvent[] {
  const rng = mulberry32(seed * 104_729 + 3);
  const type = resolved.nodes.find((n) => n.kind === "CaseType");
  const subject = (type?.label ?? "case").toLowerCase();
  const many = resolved.nodes.filter((n) => n.kind && n.count > 1 && n.kind !== "Membership" && n.kind !== "Permission");
  const out: GraphEvent[] = [];
  for (let t = 0; t < arrangement.tests; t++) {
    const name = TEST_TEMPLATES[t % TEST_TEMPLATES.length].replace("{subject}", subject) + (t >= TEST_TEMPLATES.length ? ` (${Math.floor(t / TEST_TEMPLATES.length) + 1})` : "");
    const got = many
      .slice(0, 2)
      .map((n) => {
        const item = items.find((i) => i.node === n.id && i.index === t % n.count);
        const e = item ? entities.get(item.key) : undefined;
        return e ? (n.kind === "Actor" ? `${n.label.toLowerCase()} ${e.name}` : e.name) : "";
      })
      .filter(Boolean)
      .join(", ");
    const result: TestResult = arrangeFailed && rng() < 0.5 ? "skipped" : rng() < 0.06 ? "failed" : "passed";
    out.push({ event: "test.ended", ts: ts + t, test: name, got: got || resolved.nodes.find((n) => n.kind)?.label, result });
  }
  return out;
}

/** Each item's recorded call time, and what happened to it, from a run's events (for a replay). */
export function recorded(events: readonly GraphEvent[]): { durations: Map<string, number>; actions: Map<string, Action> } {
  const durations = new Map<string, number>();
  const actions = new Map<string, Action>();
  const calls = new Map<string, { start: number; resources: string[] }>();
  for (const e of events) {
    if (e.event === "call.started") {
      const resources = e.resources ?? (e.resource ? [e.resource] : []);
      calls.set(e.call, { start: e.ts, resources });
      const action = e.attrs?.action;
      if (action === "lookup" || action === "create") for (const r of resources) actions.set(r, action);
    } else if (e.event === "call.succeeded" || e.event === "call.failed") {
      const c = calls.get(e.call);
      if (c) for (const r of c.resources) durations.set(r, e.ts - c.start);
    }
  }
  return { durations, actions };
}
