// Timing: turns the calls of a run into tasks with their waits, finds the critical path, sums things up per kind, and
// estimates where making calls faster would save the most time by rescheduling the recorded dependency graph.
// Pure TypeScript, no DOM.
//
// A task is one call. Its times:
//   queued  when its resource was asked for (`resource.discovered`),
//   ready   when what it needs was done (`resource.ready`, or else the end of its last dependency),
//   start   when it got a slot (`call.started`),
//   end     when it finished (the last attempt, retries and back-off included).
// Its predecessors are the tasks that created what it needs (`depends` edges) and the call that discovered it (`via`),
// but only those that had finished before it started: a dependency the run did not wait for is not a constraint.
// A task asked for later than its predecessors allowed (a script that awaits one call before it asks for the next)
// gets the task that finished just before it (within 10 ms) as an extra predecessor; a gap nothing explains is kept
// as a fixed lag after its predecessors, or after the start of the run.
// A teardown delete (a delete call on a resource this run created) is asked for when its step started, else when its
// resource's create ended, not when the resource was discovered. It needs that create and the deletes of what depends
// on its resource or sits under it.
import type { CallRecord, GraphStore, ResourceRecord } from "./store.ts";

export type TaskStatus = "succeeded" | "failed" | "running";

export interface Task {
  id: string;
  kind: string;
  resources: string[];
  label: string;
  /** "delete" for a call that deletes its resources. */
  action?: "delete";
  /** A delete of a resource this run created (a teardown). */
  teardown?: boolean;
  queued: number;
  ready: number;
  start: number;
  end: number;
  status: TaskStatus;
  attempts: number;
  /** Predecessors: tasks that had to finish first. */
  preds: string[];
  /** Time between the last predecessor's end (or the run's start) and `queued` that no predecessor explains. */
  lag: number;
  /** Position in start order; predecessors always come earlier. */
  index: number;
}

export interface Timeline {
  tasks: Task[];
  byId: Map<string, Task>;
  /** The task that created each resource, and the last one that deleted it. */
  taskOf: Map<string, string>;
  deleteOf: Map<string, string>;
  t0: number;
  end: number;
  makespan: number;
  concurrency: number;
  /** True when the run did not say its concurrency and the peak in flight is used. */
  concurrencyInferred: boolean;
}

/** A finish within this many ms of a later ask counts as "asked for right after". */
const SEQUENCE_MS = 10;

export function buildTimeline(store: GraphStore): Timeline {
  const lastTs = store.stats.lastTs ?? 0;
  const calls = [...store.calls.values()].sort((a, b) => a.start - b.start || order(a.id) - order(b.id));
  const taskOf = new Map<string, string>();
  const deleteOf = new Map<string, string>();
  for (const call of calls)
    for (const id of call.resources) {
      const deletes = call.action === "delete";
      if (deletes) deleteOf.set(id, call.id);
      const existing = taskOf.get(id);
      const prev = existing ? store.calls.get(existing) : undefined;
      // The call that created it: a create wins over a delete, a later successful call over an earlier failed one.
      const replaces = !prev || (prev.action === "delete" && !deletes) || ((prev.action === "delete") === deletes && (call.status === "succeeded" || prev.status !== "succeeded"));
      if (replaces) taskOf.set(id, call.id);
    }

  const tasks: Task[] = [];
  const byId = new Map<string, Task>();
  const teardown = new Set<string>();
  let t0 = Infinity;
  for (const call of calls) {
    const resources = call.resources.map((id) => store.resources.get(id)).filter((r): r is ResourceRecord => !!r);
    const first = resources[0];
    const start = call.start;
    const end = call.end ?? Math.max(lastTs, start);
    let queued = Math.min(start, ...resources.map((r) => r.discoveredAt));
    const created = call.action === "delete" ? createdEnd(store, call, resources, lastTs) : undefined;
    if (created !== undefined) {
      teardown.add(call.id);
      const step = call.step ? store.steps.get(call.step) : undefined;
      queued = Math.min(start, step && step.start <= start ? step.start : created);
    }
    t0 = Math.min(t0, queued);
    const name = first?.label ?? first?.id;
    const task: Task = {
      id: call.id,
      kind: first?.type ?? "call",
      resources: call.resources,
      label: call.action === "delete" ? (call.label ?? `Delete ${name ?? call.id}`) : (name ?? call.label ?? call.id),
      queued,
      ready: queued,
      start,
      end,
      status: call.status,
      attempts: call.attempts.length,
      preds: [],
      lag: 0,
      index: tasks.length,
    };
    if (call.action === "delete") task.action = "delete";
    if (teardown.has(call.id)) task.teardown = true;
    tasks.push(task);
    byId.set(task.id, task);
  }
  if (!tasks.length) t0 = store.stats.firstTs ?? 0;

  // Ends in order, to find "the task that finished just before".
  const byEnd = [...tasks].sort((a, b) => a.end - b.end);
  for (const task of tasks) {
    const preds = new Set<string>();
    let readyAt: number | undefined;
    for (const id of task.resources) {
      const r = store.resources.get(id);
      if (!r) continue;
      // `resource.ready` is about its create; a teardown delete is ready when what it needs is done.
      if (r.readyAt !== undefined && !task.teardown) readyAt = Math.max(readyAt ?? -Infinity, r.readyAt);
      for (const c of neededFor(task, r, taskOf, deleteOf)) {
        const p = c ? byId.get(c) : undefined;
        if (!p || p === task || p.index >= task.index || p.end > task.start) continue;
        preds.add(p.id);
      }
    }
    const predEnd = Math.max(t0, ...[...preds].map((id) => (byId.get(id) as Task).end));
    if (task.queued > predEnd + SEQUENCE_MS) {
      // Asked for later than its predecessors allowed: after the task that finished just before, if there is one.
      const before = latestEndAtOrBefore(byEnd, task.queued, task);
      if (before && task.queued - before.end <= SEQUENCE_MS && before.end > predEnd) preds.add(before.id);
    }
    task.preds = [...preds];
    const end = Math.max(t0, ...task.preds.map((id) => (byId.get(id) as Task).end));
    task.lag = Math.max(0, task.queued - end);
    task.ready = clamp(readyAt ?? Math.max(task.queued, end), task.queued, task.start);
  }

  const end = tasks.reduce((m, t) => Math.max(m, t.end), t0);
  const given = store.info.concurrency;
  const peak = Math.max(1, store.stats.peakInFlight);
  return {
    tasks,
    byId,
    taskOf,
    deleteOf,
    t0,
    end,
    makespan: Math.max(0, end - t0),
    concurrency: given ?? peak,
    concurrencyInferred: given === undefined,
  };
}

/**
 * The tasks a task needs for one of its resources: what the resource depends on and the call that found it; for a
 * teardown delete, the resource's create and the deletes of what depends on it or sits under it.
 */
export function neededFor(task: Task, r: ResourceRecord, taskOf: ReadonlyMap<string, string>, deleteOf: ReadonlyMap<string, string>): (string | undefined)[] {
  if (task.teardown) return [taskOf.get(r.id), ...[...r.dependedBy, ...r.children].map((d) => deleteOf.get(d))];
  return [...r.dependsOn.map((d) => taskOf.get(d)), r.via];
}

/** When this run's create calls for a delete's resources ended; undefined when it created none of them. */
function createdEnd(store: GraphStore, call: CallRecord, resources: readonly ResourceRecord[], lastTs: number): number | undefined {
  let end: number | undefined;
  for (const r of resources)
    for (const id of r.calls) {
      const c = store.calls.get(id);
      if (!c || c.action === "delete" || c.start > call.start) continue;
      end = Math.max(end ?? -Infinity, c.end ?? lastTs);
    }
  return end;
}

function order(callId: string): number {
  const n = /(\d+)$/.exec(callId);
  return n ? Number(n[1]) : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function latestEndAtOrBefore(byEnd: Task[], time: number, not: Task): Task | undefined {
  let lo = 0;
  let hi = byEnd.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (byEnd[mid].end <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  for (let i = found; i >= 0; i--) if (byEnd[i] !== not && byEnd[i].index < not.index) return byEnd[i];
  return undefined;
}

// ---------------------------------------------------------------- critical path

export interface PathStep {
  task: string;
  /** Why this task could not start earlier: it waited for `dependency`, for a free `slot`, or it is the `start`. */
  waitedFor: "dependency" | "slot" | "start";
}

/**
 * The critical path, first task first: from the task that finished last, back through whatever held each task up —
 * the predecessor that finished last, or, when the task waited for a slot after that, the task that freed the slot.
 */
export function criticalPath(tl: Timeline): PathStep[] {
  if (!tl.tasks.length) return [];
  const byEnd = [...tl.tasks].sort((a, b) => a.end - b.end);
  let current = tl.tasks.reduce((a, b) => (b.end > a.end || (b.end === a.end && b.index > a.index) ? b : a));
  const steps: PathStep[] = [];
  const seen = new Set<string>();
  for (;;) {
    seen.add(current.id);
    const preds = current.preds.map((id) => tl.byId.get(id) as Task);
    const dep = preds.reduce<Task | undefined>((a, b) => (!a || b.end > a.end ? b : a), undefined);
    const depEnd = dep ? dep.end : tl.t0 + current.lag;
    let next: Task | undefined = dep;
    let waitedFor: PathStep["waitedFor"] = dep ? "dependency" : "start";
    if (current.start - Math.max(depEnd, current.queued) > 1) {
      const freed = latestEndAtOrBefore(byEnd, current.start, current);
      if (freed && freed.end > depEnd && current.start - freed.end <= 1) {
        next = freed;
        waitedFor = "slot";
      }
    }
    steps.push({ task: current.id, waitedFor });
    if (!next || seen.has(next.id)) break;
    current = next;
  }
  return steps.reverse();
}

// ---------------------------------------------------------------- per kind

export interface KindStats {
  kind: string;
  calls: number;
  resources: number;
  failed: number;
  totalMs: number;
  meanMs: number;
  p95Ms: number;
  /** Mean time waiting for dependencies and for a free slot. */
  waitDependenciesMs: number;
  waitSlotMs: number;
  /** Time this kind's calls spend on the critical path. */
  criticalMs: number;
  criticalCalls: number;
}

export function kindStats(tl: Timeline, path: readonly PathStep[] = criticalPath(tl)): KindStats[] {
  const onPath = new Set(path.map((s) => s.task));
  const groups = new Map<string, Task[]>();
  for (const t of tl.tasks) {
    const list = groups.get(t.kind);
    if (list) list.push(t);
    else groups.set(t.kind, [t]);
  }
  const out: KindStats[] = [];
  for (const [kind, list] of groups) {
    const durations = list.map((t) => t.end - t.start).sort((a, b) => a - b);
    const total = durations.reduce((s, d) => s + d, 0);
    const critical = list.filter((t) => onPath.has(t.id));
    out.push({
      kind,
      calls: list.length,
      resources: list.reduce((s, t) => s + t.resources.length, 0),
      failed: list.filter((t) => t.status === "failed").length,
      totalMs: total,
      meanMs: total / list.length,
      p95Ms: percentile(durations, 0.95),
      waitDependenciesMs: list.reduce((s, t) => s + (t.ready - t.queued), 0) / list.length,
      waitSlotMs: list.reduce((s, t) => s + (t.start - t.ready), 0) / list.length,
      criticalMs: critical.reduce((s, t) => s + (t.end - t.start), 0),
      criticalCalls: critical.length,
    });
  }
  return out.sort((a, b) => b.criticalMs - a.criticalMs || b.totalMs - a.totalMs);
}

/** The p-th percentile of sorted values (nearest rank). */
export function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

// ---------------------------------------------------------------- rescheduling

export interface Schedule {
  start: Map<string, number>;
  end: Map<string, number>;
  makespan: number;
}

/**
 * Replays the recorded dependency graph with other durations: a task is released when its predecessors are done (plus
 * its lag), then takes the first free slot of `concurrency`, in release order (ties by the recorded start order).
 */
export function reschedule(tl: Timeline, duration: (task: Task) => number, concurrency = tl.concurrency): Schedule {
  const tasks = tl.tasks;
  const start = new Map<string, number>();
  const end = new Map<string, number>();
  const waiting = new Map<string, number>();
  const successors = new Map<string, string[]>();
  for (const t of tasks) {
    waiting.set(t.id, t.preds.length);
    for (const p of t.preds) {
      const list = successors.get(p);
      if (list) list.push(t.id);
      else successors.set(p, [t.id]);
    }
  }
  const released = new Heap<{ time: number; index: number; id: string }>((a, b) => a.time - b.time || a.index - b.index);
  const running = new Heap<{ time: number; index: number; id: string }>((a, b) => a.time - b.time || a.index - b.index);
  for (const t of tasks) if (t.preds.length === 0) released.push({ time: tl.t0 + t.lag, index: t.index, id: t.id });

  const slots = Math.max(1, Math.floor(concurrency));
  let now = tl.t0;
  let finished = 0;
  let last = tl.t0;
  while (finished < tasks.length) {
    const nextRelease = released.peek();
    if (running.size < slots && nextRelease && nextRelease.time <= now) {
      released.pop();
      const t = tl.byId.get(nextRelease.id) as Task;
      const d = Math.max(0, duration(t));
      start.set(t.id, now);
      end.set(t.id, now + d);
      running.push({ time: now + d, index: t.index, id: t.id });
      continue;
    }
    const nextEnd = running.peek();
    const canStart = running.size < slots && nextRelease;
    const candidates = [nextEnd?.time ?? Infinity, canStart ? nextRelease.time : Infinity];
    const target = Math.min(...candidates);
    if (target === Infinity) break; // A cycle cannot happen (predecessors come earlier), but never loop forever.
    now = Math.max(now, target);
    while (running.peek() && (running.peek() as { time: number }).time <= now) {
      const done = running.pop() as { time: number; id: string };
      finished++;
      last = Math.max(last, done.time);
      for (const s of successors.get(done.id) ?? []) {
        const left = (waiting.get(s) ?? 1) - 1;
        waiting.set(s, left);
        if (left === 0) {
          const task = tl.byId.get(s) as Task;
          const predEnd = Math.max(...task.preds.map((p) => end.get(p) ?? now));
          released.push({ time: predEnd + task.lag, index: task.index, id: s });
        }
      }
    }
  }
  return { start, end, makespan: Math.max(0, last - tl.t0) };
}

// ---------------------------------------------------------------- impact

export interface ImpactRow {
  /** What is made faster. */
  scope: "kind" | "task" | "all" | "concurrency";
  label: string;
  kind?: string;
  task?: string;
  makespanMs: number;
  savedMs: number;
  /** Saved as a share of the baseline makespan, 0..1. */
  savedShare: number;
}

export interface Impact {
  /** The makespan of the recorded run. */
  recordedMs: number;
  /** The makespan of the recorded graph rescheduled with the recorded durations: what the rows are compared with. */
  baselineMs: number;
  faster: number;
  rows: ImpactRow[];
}

export interface ImpactOptions {
  /** How much faster, 0..1 (0.5 halves the durations). */
  faster?: number;
  /** How many single calls from the critical path to try. */
  topTasks?: number;
}

/**
 * For each kind, and for the longest calls on the critical path: the makespan when those calls are `faster`
 * (0.5 = half the time), all else equal. Ranked by time saved. Two reference rows: every call faster, and twice the
 * concurrency.
 */
export function impact(tl: Timeline, options: ImpactOptions = {}): Impact {
  const faster = Math.min(0.99, Math.max(0, options.faster ?? 0.5));
  const keep = 1 - faster;
  const base = (t: Task) => t.end - t.start;
  const baseline = reschedule(tl, base).makespan;
  const rows: ImpactRow[] = [];
  const row = (scope: ImpactRow["scope"], label: string, makespan: number, extra: Partial<ImpactRow> = {}) => {
    const saved = baseline - makespan;
    rows.push({ scope, label, makespanMs: makespan, savedMs: saved, savedShare: baseline > 0 ? saved / baseline : 0, ...extra });
  };
  const kinds = [...new Set(tl.tasks.map((t) => t.kind))];
  for (const kind of kinds)
    row("kind", `Every ${kind} call`, reschedule(tl, (t) => (t.kind === kind ? base(t) * keep : base(t))).makespan, { kind });
  const path = criticalPath(tl);
  const longest = path
    .map((s) => tl.byId.get(s.task) as Task)
    .sort((a, b) => base(b) - base(a) || a.index - b.index)
    .slice(0, options.topTasks ?? 8);
  for (const task of longest)
    row("task", `${task.kind} ${task.label}`, reschedule(tl, (t) => (t === task ? base(t) * keep : base(t))).makespan, {
      task: task.id,
      kind: task.kind,
    });
  row("all", "Every call", reschedule(tl, (t) => base(t) * keep).makespan);
  row("concurrency", `Concurrency ${tl.concurrency} → ${tl.concurrency * 2}`, reschedule(tl, base, tl.concurrency * 2).makespan);
  rows.sort((a, b) => b.savedMs - a.savedMs || a.label.localeCompare(b.label));
  return { recordedMs: tl.makespan, baselineMs: baseline, faster, rows };
}

// ---------------------------------------------------------------- a small binary heap

class Heap<T> {
  #items: T[] = [];
  #before: (a: T, b: T) => number;

  constructor(compare: (a: T, b: T) => number) {
    this.#before = compare;
  }

  get size(): number {
    return this.#items.length;
  }

  peek(): T | undefined {
    return this.#items[0];
  }

  push(item: T): void {
    const a = this.#items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.#before(a[i], a[p]) >= 0) break;
      [a[i], a[p]] = [a[p], a[i]];
      i = p;
    }
  }

  pop(): T | undefined {
    const a = this.#items;
    const top = a[0];
    const last = a.pop();
    if (a.length && last !== undefined) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.#before(a[l], a[m]) < 0) m = l;
        if (r < a.length && this.#before(a[r], a[m]) < 0) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}
