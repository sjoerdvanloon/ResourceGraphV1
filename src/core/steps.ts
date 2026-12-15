// The steps model: calls aggregated per step (a collection and an operation, like "Users" / "createUser"), the
// dependencies between steps (from the instances' own dependencies), waves (dependency depth), columns for the steps
// view, and per step what making it faster would save (from `reschedule`). Logs without steps fall back to one step
// per kind: operation "create <kind>", collection <kind>. Pure TypeScript, no DOM.
import { GraphStore, type CallRecord } from "./store.ts";
import type { GraphEvent } from "./events.ts";
import { buildTimeline, criticalPath, neededFor, percentile, reschedule, type PathStep, type Task, type Timeline } from "./timing.ts";

/** "collection" and "wave" columns; "attr:<name>" keeps collection columns and splits each step per attribute value. */
export type GroupBy = "collection" | "wave" | `attr:${string}`;

export interface StepIdentity {
  collection: string;
  operation: string;
}

export interface StepNode {
  /** Unique in the model: the base key, plus the attribute value when split. */
  key: string;
  /** Collection and operation only: what matches the same step across runs. */
  base: string;
  collection: string;
  operation: string;
  /** "createUser" → "Create user". */
  name: string;
  /** The attribute value this node is split on, when grouped by an attribute. */
  value?: string;
  kinds: string[];
  /** Task (call) ids, in start order. */
  tasks: string[];
  resources: number;
  calls: number;
  failed: number;
  /** Calls that needed more than one attempt. */
  retried: number;
  running: number;
  /** The sum of the calls' durations. */
  totalMs: number;
  meanMs: number;
  p95Ms: number;
  /** Wall-clock time during which at least one of its calls ran. */
  busyMs: number;
  /** Mean per call: from asked for to started, split into waiting for dependencies and for a free slot. */
  waitMs: number;
  waitDepsMs: number;
  waitSlotMs: number;
  firstStart: number;
  lastEnd: number;
  /** 1 for a step that needs no other step; otherwise one more than the deepest step it needs. */
  wave: number;
  /** Keys of the steps whose instances it needs, and of the steps that need it. */
  needs: string[];
  neededBy: string[];
  /** One of its calls is on the critical path. */
  critical: boolean;
}

export interface StepEdge {
  from: string;
  to: string;
  /** How many instance dependencies it stands for. */
  count: number;
}

export interface StepColumn {
  key: string;
  title: string;
  /** "Collection", or what a wave waits for. */
  sub: string;
  nodes: string[];
  calls: number;
  totalMs: number;
}

export interface StepModel {
  groupBy: GroupBy;
  nodes: StepNode[];
  byKey: Map<string, StepNode>;
  edges: StepEdge[];
  columns: StepColumn[];
  /** The task (call) id → its node key. */
  nodeOf: Map<string, string>;
  /** Attribute names the run's calls carry, for "group by". */
  attributes: string[];
  makespan: number;
}

const SEP = "\u0000";

export function baseKey(id: StepIdentity): string {
  return `${id.collection}${SEP}${id.operation}`;
}

/** A call's step: its own operation and collection, else its step's, else "create <kind>" in collection <kind>. */
export function identityOf(store: GraphStore, call: CallRecord): StepIdentity {
  const step = call.step ? store.steps.get(call.step) : undefined;
  const kind = (call.resource && store.resources.get(call.resource)?.type) || "call";
  return {
    collection: call.collection ?? step?.collection ?? kind,
    operation: call.operation ?? step?.operation ?? `create ${kind}`,
  };
}

/** "createUser" → "Create user", "create CaseType" → "Create case type", "deployAPI" → "Deploy API". */
export function stepName(operation: string): string {
  const words = operation
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  return words
    .map((w, i) => {
      const plain = /^[A-Z][a-z0-9]*$/.test(w) ? w.toLowerCase() : w;
      return i === 0 ? plain.charAt(0).toUpperCase() + plain.slice(1) : plain;
    })
    .join(" ");
}

interface Acc {
  node: StepNode;
  durations: number[];
  intervals: [number, number][];
  wait: number;
  waitDeps: number;
  waitSlot: number;
  resources: Set<string>;
  kinds: Set<string>;
}

export function buildStepModel(store: GraphStore, tl: Timeline, groupBy: GroupBy = "collection", path: readonly PathStep[] = criticalPath(tl)): StepModel {
  const attr = groupBy.startsWith("attr:") ? groupBy.slice(5) : undefined;
  const onPath = new Set(path.map((s) => s.task));
  const accs = new Map<string, Acc>();
  const nodeOf = new Map<string, string>();
  const attributes = new Set<string>();

  for (const task of tl.tasks) {
    const call = store.calls.get(task.id);
    if (!call) continue;
    for (const name of Object.keys(call.attrs ?? {})) attributes.add(name);
    const id = identityOf(store, call);
    const base = baseKey(id);
    const value = attr ? call.attrs?.[attr] : undefined;
    const key = value === undefined ? base : `${base}${SEP}${value}`;
    let acc = accs.get(key);
    if (!acc) {
      const node: StepNode = {
        key,
        base,
        collection: id.collection,
        operation: id.operation,
        name: value === undefined ? stepName(id.operation) : `${stepName(id.operation)} · ${value}`,
        kinds: [],
        tasks: [],
        resources: 0,
        calls: 0,
        failed: 0,
        retried: 0,
        running: 0,
        totalMs: 0,
        meanMs: 0,
        p95Ms: 0,
        busyMs: 0,
        waitMs: 0,
        waitDepsMs: 0,
        waitSlotMs: 0,
        firstStart: task.start,
        lastEnd: task.end,
        wave: 1,
        needs: [],
        neededBy: [],
        critical: false,
      };
      if (value !== undefined) node.value = value;
      acc = { node, durations: [], intervals: [], wait: 0, waitDeps: 0, waitSlot: 0, resources: new Set(), kinds: new Set() };
      accs.set(key, acc);
    }
    const n = acc.node;
    nodeOf.set(task.id, key);
    n.tasks.push(task.id);
    n.calls++;
    if (task.status === "failed") n.failed++;
    if (task.status === "running") n.running++;
    if (task.attempts > 1) n.retried++;
    if (onPath.has(task.id)) n.critical = true;
    const d = Math.max(0, task.end - task.start);
    acc.durations.push(d);
    acc.intervals.push([task.start, task.end]);
    n.totalMs += d;
    acc.wait += Math.max(0, task.start - task.queued);
    acc.waitDeps += Math.max(0, task.ready - task.queued);
    acc.waitSlot += Math.max(0, task.start - task.ready);
    n.firstStart = Math.min(n.firstStart, task.start);
    n.lastEnd = Math.max(n.lastEnd, task.end);
    acc.kinds.add(task.kind);
    for (const r of task.resources) acc.resources.add(r);
  }

  for (const acc of accs.values()) {
    const n = acc.node;
    const sorted = [...acc.durations].sort((a, b) => a - b);
    n.meanMs = n.calls ? n.totalMs / n.calls : 0;
    n.p95Ms = percentile(sorted, 0.95);
    n.busyMs = unionLength(acc.intervals);
    n.waitMs = n.calls ? acc.wait / n.calls : 0;
    n.waitDepsMs = n.calls ? acc.waitDeps / n.calls : 0;
    n.waitSlotMs = n.calls ? acc.waitSlot / n.calls : 0;
    n.resources = acc.resources.size;
    n.kinds = [...acc.kinds];
  }

  // Edges between steps from the instances' dependencies: a resource's `dependsOn` and the call that found it.
  const edgeCount = new Map<string, number>();
  for (const task of tl.tasks) {
    const to = nodeOf.get(task.id);
    if (!to) continue;
    for (const id of task.resources) {
      const r = store.resources.get(id);
      if (!r) continue;
      const sources = neededFor(task, r, tl.taskOf, tl.deleteOf);
      for (const s of sources) {
        const from = s ? nodeOf.get(s) : undefined;
        if (!from || from === to) continue;
        const k = `${from}${SEP}${SEP}${to}`;
        edgeCount.set(k, (edgeCount.get(k) ?? 0) + 1);
      }
    }
  }
  const edges: StepEdge[] = [];
  for (const [k, count] of edgeCount) {
    const [from, to] = k.split(`${SEP}${SEP}`);
    edges.push({ from, to, count });
    const a = accs.get(from)?.node;
    const b = accs.get(to)?.node;
    if (a && b) {
      a.neededBy.push(to);
      b.needs.push(from);
    }
  }

  const nodes = [...accs.values()].map((a) => a.node);
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  assignWaves(nodes, byKey);
  const order = (a: StepNode, b: StepNode) => a.wave - b.wave || a.firstStart - b.firstStart || a.name.localeCompare(b.name);
  nodes.sort(order);

  const columns: StepColumn[] = [];
  const column = (key: string, title: string, sub: string, members: StepNode[]) =>
    columns.push({
      key,
      title,
      sub,
      nodes: members.map((n) => n.key),
      calls: members.reduce((s, n) => s + n.calls, 0),
      totalMs: members.reduce((s, n) => s + n.totalMs, 0),
    });
  if (groupBy === "wave") {
    const waves = [...new Set(nodes.map((n) => n.wave))].sort((a, b) => a - b);
    for (const w of waves) column(`wave:${w}`, `Wave ${w}`, w === 1 ? "Needs nothing" : `Waits for wave ${w - 1}`, nodes.filter((n) => n.wave === w));
  } else {
    const collections = new Map<string, StepNode[]>();
    for (const n of nodes) {
      const list = collections.get(n.collection);
      if (list) list.push(n);
      else collections.set(n.collection, [n]);
    }
    // Collections in dependency order: by their earliest wave, then by when they started.
    const ordered = [...collections.entries()].sort(
      ([, a], [, b]) => Math.min(...a.map((n) => n.wave)) - Math.min(...b.map((n) => n.wave)) || Math.min(...a.map((n) => n.firstStart)) - Math.min(...b.map((n) => n.firstStart)),
    );
    for (const [name, members] of ordered) column(`collection:${name}`, name, "Collection", members);
  }

  return { groupBy, nodes, byKey, edges, columns, nodeOf, attributes: [...attributes].sort(), makespan: tl.makespan };
}

/** Longest path from the steps that need nothing; steps in a cycle get one more than what is known so far. */
function assignWaves(nodes: StepNode[], byKey: Map<string, StepNode>): void {
  const wave = new Map<string, number>();
  const pending = new Map(nodes.map((n) => [n.key, n.needs.filter((k) => byKey.has(k)).length]));
  const queue = nodes.filter((n) => pending.get(n.key) === 0).map((n) => n.key);
  for (const k of queue) wave.set(k, 1);
  while (queue.length) {
    const k = queue.shift() as string;
    const w = wave.get(k) ?? 1;
    for (const next of byKey.get(k)?.neededBy ?? []) {
      wave.set(next, Math.max(wave.get(next) ?? 1, w + 1));
      const left = (pending.get(next) ?? 0) - 1;
      pending.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  // What is left sits in a cycle: place it after everything it needs that has a wave.
  for (let round = 0; round < nodes.length && wave.size < nodes.length; round++)
    for (const n of nodes) {
      if (wave.has(n.key)) continue;
      const known = n.needs.map((k) => wave.get(k)).filter((w): w is number => w !== undefined);
      if (known.length || round === nodes.length - 1) wave.set(n.key, Math.max(0, ...known) + 1);
    }
  for (const n of nodes) n.wave = wave.get(n.key) ?? 1;
}

function unionLength(intervals: [number, number][]): number {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let start = -Infinity;
  let end = -Infinity;
  for (const [s, e] of sorted) {
    if (s > end) {
      if (end > start) total += end - start;
      start = s;
      end = e;
    } else end = Math.max(end, e);
  }
  if (end > start) total += end - start;
  return total;
}

export interface StepImpact {
  /** The rescheduled run with every call as recorded. */
  baselineMs: number;
  /** Per node key: how much shorter the run gets when its calls take `faster` less time. */
  savedMs: Map<string, number>;
  faster: number;
}

/** What making each step `faster` (0.5 = twice as fast) would save, by rescheduling the recorded run. */
export function stepImpacts(tl: Timeline, model: StepModel, faster = 0.5): StepImpact {
  const keep = 1 - Math.min(0.99, Math.max(0, faster));
  const full = (t: Task) => t.end - t.start;
  const baseline = reschedule(tl, full).makespan;
  const savedMs = new Map<string, number>();
  for (const node of model.nodes) {
    const mine = new Set(node.tasks);
    const makespan = reschedule(tl, (t) => (mine.has(t.id) ? full(t) * keep : full(t))).makespan;
    savedMs.set(node.key, Math.max(0, baseline - makespan));
  }
  return { baselineMs: baseline, savedMs, faster };
}

/** The step most worth speeding up (most saved), or the busiest one when no single step would save anything. */
export function worthiest(model: StepModel, impacts: StepImpact): { node: StepNode; savedMs: number } | undefined {
  let best: { node: StepNode; savedMs: number } | undefined;
  for (const node of model.nodes) {
    const saved = impacts.savedMs.get(node.key) ?? 0;
    if (!best || saved > best.savedMs || (saved === best.savedMs && node.busyMs > best.node.busyMs)) best = { node, savedMs: saved };
  }
  return best;
}

export interface StepTotals {
  makespan: number;
  /** With `withImpact`: the step most worth speeding up and what twice as fast would save. */
  worthiest?: { key: string; name: string; totalMs: number; savedMs: number };
  /** Per node key (base key when not split by an attribute). */
  steps: Map<string, Pick<StepNode, "key" | "collection" | "operation" | "name" | "calls" | "failed" | "retried" | "totalMs" | "meanMs" | "p95Ms" | "busyMs">>;
}

/** A saved run's steps, for "this step in every run" and the runs matrix. */
export function stepTotals(events: readonly GraphEvent[], groupBy: GroupBy = "collection", withImpact = false): StepTotals {
  const store = new GraphStore();
  store.applyAll(events);
  const tl = buildTimeline(store);
  const model = buildStepModel(store, tl, groupBy === "wave" ? "collection" : groupBy, withImpact ? criticalPath(tl) : []);
  let best: StepTotals["worthiest"];
  if (withImpact && model.nodes.length) {
    const w = worthiest(model, stepImpacts(tl, model));
    if (w) best = { key: w.node.key, name: w.node.name, totalMs: w.node.totalMs, savedMs: w.savedMs };
  }
  const steps: StepTotals["steps"] = new Map();
  for (const n of model.nodes)
    steps.set(n.key, {
      key: n.key,
      collection: n.collection,
      operation: n.operation,
      name: n.name,
      calls: n.calls,
      failed: n.failed,
      retried: n.retried,
      totalMs: n.totalMs,
      meanMs: n.meanMs,
      p95Ms: n.p95Ms,
      busyMs: n.busyMs,
    });
  return best ? { makespan: tl.makespan, steps, worthiest: best } : { makespan: tl.makespan, steps };
}
