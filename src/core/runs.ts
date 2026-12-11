// Runs: a saved run is its events (event format version 2) with a name, a date, where it came from and a summary.
// The run format is versioned separately from the event format: RUN_FORMAT_VERSION describes the wrapper.
// Storage sits behind `RunStore`, so the browser's IndexedDB today and a PostgreSQL-backed API later are
// interchangeable (see AGENTS.md, "Runs and storage"). Pure TypeScript, no DOM.
import { RUN_SOURCES, type GraphEvent, type RunSource } from "./events.ts";
import { parseNdjson, type LineError } from "./ndjson.ts";
import { GraphStore } from "./store.ts";
import { buildTimeline, criticalPath, kindStats, type KindStats, type Timeline } from "./timing.ts";

export const RUN_FORMAT = "resourcegraph.run";
export const RUN_FORMAT_VERSION = 1;
const MAX_NAME = 120;

export interface RunSummary {
  resources: number;
  calls: number;
  failed: number;
  retries: number;
  makespanMs: number;
  concurrency: number;
  /** Resources per kind. */
  kinds: Record<string, number>;
}

/** Everything about a run except its events: what a list shows. */
export interface RunMeta {
  id: string;
  name: string;
  /** ISO date and time it was saved. */
  createdAt: string;
  source: RunSource;
  /** For simulated runs: the scenario and its knobs. */
  scenario?: string;
  settings?: Record<string, number>;
  summary: RunSummary;
  eventCount: number;
}

export interface StoredRun extends RunMeta {
  events: GraphEvent[];
}

/** The export file: one JSON object. */
export interface RunFile {
  format: typeof RUN_FORMAT;
  version: typeof RUN_FORMAT_VERSION;
  run: StoredRun;
}

/** Where runs are kept. The browser uses IndexedDB (src/ui/run-store-idb.ts); tests use MemoryRunStore. */
export interface RunStore {
  /** All runs without their events, newest first. */
  list(): Promise<RunMeta[]>;
  get(id: string): Promise<StoredRun | undefined>;
  /** Adds the run, or replaces the one with the same id. */
  put(run: StoredRun): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export class MemoryRunStore implements RunStore {
  #runs = new Map<string, StoredRun>();

  async list(): Promise<RunMeta[]> {
    return [...this.#runs.values()].map(metaOf).sort(newestFirst);
  }

  async get(id: string): Promise<StoredRun | undefined> {
    const run = this.#runs.get(id);
    return run ? structuredClone(run) : undefined;
  }

  async put(run: StoredRun): Promise<void> {
    this.#runs.set(run.id, structuredClone(run));
  }

  async rename(id: string, name: string): Promise<void> {
    const run = this.#runs.get(id);
    if (run) run.name = cleanName(name, run.name);
  }

  async remove(id: string): Promise<void> {
    this.#runs.delete(id);
  }
}

export function metaOf(run: StoredRun): RunMeta {
  const meta: Partial<StoredRun> = { ...run };
  delete meta.events;
  return meta as RunMeta;
}

export function newestFirst(a: RunMeta, b: RunMeta): number {
  return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

export function cleanName(name: string, fallback = "Run"): string {
  const trimmed = name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
  return trimmed || fallback;
}

function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return c?.randomUUID ? c.randomUUID() : `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Folds the events into a store and a timeline. */
export function analyse(events: readonly GraphEvent[]): { store: GraphStore; timeline: Timeline } {
  const store = new GraphStore();
  store.applyAll(events);
  return { store, timeline: buildTimeline(store) };
}

export function summarize(events: readonly GraphEvent[]): RunSummary {
  const { store, timeline } = analyse(events);
  const s = store.stats;
  return {
    resources: s.resources,
    calls: s.callsStarted,
    failed: s.failed,
    retries: s.retries,
    makespanMs: timeline.makespan,
    concurrency: timeline.concurrency,
    kinds: Object.fromEntries([...s.byType.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
  };
}

export interface NewRun {
  name: string;
  source: RunSource;
  events: readonly GraphEvent[];
  id?: string;
  createdAt?: string;
  scenario?: string;
  settings?: Record<string, number>;
}

export function makeRun(input: NewRun): StoredRun {
  const run: StoredRun = {
    id: input.id ?? newId(),
    name: cleanName(input.name),
    createdAt: input.createdAt ?? new Date().toISOString(),
    source: input.source,
    summary: summarize(input.events),
    eventCount: input.events.length,
    events: [...input.events],
  };
  if (input.scenario) run.scenario = input.scenario;
  if (input.settings) run.settings = { ...input.settings };
  return run;
}

export function toRunFile(run: StoredRun): string {
  const file: RunFile = { format: RUN_FORMAT, version: RUN_FORMAT_VERSION, run };
  return JSON.stringify(file);
}

export type ImportResult = { ok: true; run: StoredRun; errors: LineError[] } | { ok: false; error: string };

/**
 * Reads an exported run file, or an NDJSON log (a recorder's output, a downloaded log). The events are checked one by
 * one like any log; the summary is computed again rather than trusted. An imported run gets a new id.
 */
export function parseRunFile(text: string, fileName = "Imported run", now: () => number = Date.now): ImportResult {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "the file is empty" };
  if (trimmed.startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      value = undefined;
    }
    if (value && typeof value === "object" && (value as { format?: unknown }).format === RUN_FORMAT) {
      const file = value as { version?: unknown; run?: unknown };
      if (file.version !== RUN_FORMAT_VERSION) return { ok: false, error: `unsupported run format version ${String(file.version)}` };
      const run = file.run as Partial<StoredRun> | undefined;
      if (!run || typeof run !== "object" || !Array.isArray(run.events)) return { ok: false, error: "the run has no events" };
      const log = parseNdjson(JSON.stringify(run.events), now);
      if (!log.events.length) return { ok: false, error: "none of the run's events could be read" };
      const source = (RUN_SOURCES as readonly unknown[]).includes(run.source) ? (run.source as RunSource) : "replayed";
      const created = typeof run.createdAt === "string" && !Number.isNaN(Date.parse(run.createdAt)) ? run.createdAt : undefined;
      const settings = cleanSettings(run.settings);
      return {
        ok: true,
        errors: log.errors,
        run: makeRun({
          name: typeof run.name === "string" ? run.name : fileName,
          source,
          events: log.events,
          createdAt: created,
          scenario: typeof run.scenario === "string" ? run.scenario.slice(0, 60) : undefined,
          settings,
        }),
      };
    }
  }
  const log = parseNdjson(text, now);
  if (!log.events.length) return { ok: false, error: log.errors[0] ? `line ${log.errors[0].line}: ${log.errors[0].error}` : "no events" };
  let name: string | undefined;
  let source: RunSource = "recorded";
  for (const e of log.events)
    if (e.event === "run.info") {
      name = e.name ?? name;
      source = e.source ?? source;
    }
  return { ok: true, errors: log.errors, run: makeRun({ name: name ?? fileName, source, events: log.events }) };
}

function cleanSettings(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, v] of Object.entries(value).slice(0, 100))
    if (typeof v === "number" && Number.isFinite(v) && key.length <= 60) out[key] = v;
  return out;
}

// ---------------------------------------------------------------- compare

export interface KindDelta {
  kind: string;
  a?: KindStats;
  b?: KindStats;
}

export interface PathSummary {
  /** Kinds along the path, repeats merged: [["User", 2], ["Membership", 1], ...]. */
  kinds: [string, number][];
  calls: number;
  resources: string[];
}

export interface RunComparison {
  makespan: [number, number];
  calls: [number, number];
  resources: [number, number];
  failed: [number, number];
  retries: [number, number];
  concurrency: [number, number];
  kinds: KindDelta[];
  path: [PathSummary, PathSummary];
  /** Resources on A's critical path that are not on B's, and the other way round. */
  onlyOnA: string[];
  onlyOnB: string[];
}

function pathSummary(timeline: Timeline): PathSummary {
  const steps = criticalPath(timeline);
  const kinds: [string, number][] = [];
  const resources: string[] = [];
  for (const step of steps) {
    const task = timeline.byId.get(step.task);
    if (!task) continue;
    resources.push(...task.resources);
    const last = kinds[kinds.length - 1];
    if (last && last[0] === task.kind) last[1]++;
    else kinds.push([task.kind, 1]);
  }
  return { kinds, calls: steps.length, resources };
}

export function compareRuns(a: StoredRun, b: StoredRun): RunComparison {
  const ra = analyse(a.events);
  const rb = analyse(b.events);
  const ka = kindStats(ra.timeline);
  const kb = kindStats(rb.timeline);
  const names = [...new Set([...ka.map((k) => k.kind), ...kb.map((k) => k.kind)])];
  const kinds = names.map((kind) => ({ kind, a: ka.find((k) => k.kind === kind), b: kb.find((k) => k.kind === kind) }));
  kinds.sort((x, y) => Math.max(y.a?.criticalMs ?? 0, y.b?.criticalMs ?? 0) - Math.max(x.a?.criticalMs ?? 0, x.b?.criticalMs ?? 0));
  const pa = pathSummary(ra.timeline);
  const pb = pathSummary(rb.timeline);
  const setA = new Set(pa.resources);
  const setB = new Set(pb.resources);
  const sa = ra.store.stats;
  const sb = rb.store.stats;
  return {
    makespan: [ra.timeline.makespan, rb.timeline.makespan],
    calls: [sa.callsStarted, sb.callsStarted],
    resources: [sa.resources, sb.resources],
    failed: [sa.failed, sb.failed],
    retries: [sa.retries, sb.retries],
    concurrency: [ra.timeline.concurrency, rb.timeline.concurrency],
    kinds,
    path: [pa, pb],
    onlyOnA: pa.resources.filter((id) => !setB.has(id)),
    onlyOnB: pb.resources.filter((id) => !setA.has(id)),
  };
}
