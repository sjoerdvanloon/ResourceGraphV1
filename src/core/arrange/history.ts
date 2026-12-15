// Arrange runs as saved runs: how they are named and tagged in the RunStore, the simulated history a first visit
// starts with (unless the address says `?noseed`), and what the Arrangements table and Insights read from them (time, sparkline, health, pipeline totals).
import type { GraphEvent } from "../events.ts";
import type { NewRun, RunMeta } from "../runs.ts";
import { REUSE_SCOPES, resolve, type Arrangement, type Block, type Resolved, type Reuse } from "./blueprint.ts";
import { atRevision, historyPlan } from "./examples.ts";
import { emptyEnv, SimEnvironment, simulateArrangement } from "./simulate.ts";

export const ARRANGE_PREFIX = "arrange:";

/** The arrangement a saved run arranged, or undefined for another kind of run. */
export function arrangementOf(meta: Pick<RunMeta, "scenario">): string | undefined {
  return meta.scenario?.startsWith(ARRANGE_PREFIX) ? meta.scenario.slice(ARRANGE_PREFIX.length) : undefined;
}

/** A saved run for an arrange run's events. */
export function arrangeRun(arrangement: Arrangement, events: readonly GraphEvent[], pipeline: number, createdAt?: string, id?: string): NewRun {
  let testsFailed = 0;
  let tests = 0;
  for (const e of events)
    if (e.event === "test.ended") {
      tests++;
      if (e.result === "failed") testsFailed++;
    }
  return {
    id,
    name: `${arrangement.name} · pipeline ${pipeline}`,
    source: "simulated",
    events,
    createdAt,
    scenario: `${ARRANGE_PREFIX}${arrangement.id}`,
    settings: { revision: arrangement.revision, concurrency: arrangement.concurrency ?? 8, pipeline, tests, testsFailed },
  };
}

/** Steps that fail now and then in the simulated history: a node's own chance that a call attempt fails. */
export const HISTORY_FLAKY: Record<string, Record<string, number>> = {
  "damage-report-approval": { permApprove: 0.3 },
  "leave-request-team": { handler: 0.02 },
  "permission-matrix": { groupMembers: 0.01 },
};

/** The simulated history of `pipelines` pipelines, a day apart, ending before `now`. */
export function seedHistory(arrangements: readonly Arrangement[], blocks: readonly Block[], now = Date.now(), pipelines = 10): NewRun[] {
  const runs: NewRun[] = [];
  let env: SimEnvironment | null = null;
  let current = 0;
  let i = 0;
  for (const step of historyPlan(pipelines)) {
    const arrangement = arrangements.find((a) => a.id === step.arrangement.id);
    if (!arrangement) continue;
    if (step.pipeline !== current) {
      current = step.pipeline;
      env = new SimEnvironment({ ...emptyEnv(), pipeline: current }, "");
    }
    const at = atRevision(arrangement, step.revision);
    const suiteEnv = new SimEnvironment(env!.state, at.suite);
    const flaky = new Map(Object.entries(HISTORY_FLAKY[at.id] ?? {}));
    const result = simulateArrangement(at, blocks, { env: suiteEnv, seed: step.pipeline * 101 + i, tests: true, flaky, retries: 1, name: at.name });
    const createdAt = new Date(now - (pipelines - step.pipeline + 1) * 86_400_000 + i * 60_000).toISOString();
    runs.push(arrangeRun(at, result.events, step.pipeline, createdAt));
    i++;
  }
  return runs;
}

/** The page address setting that keeps the simulated history away: `?noseed` (`?noseed=0` or `=false` does not). */
export const NO_SEED_PARAM = "noseed";

/** Whether the page's query string (`location.search`) asks to start without the simulated history. */
export function noSeedAsked(search: string): boolean {
  const params = new URLSearchParams(search);
  if (!params.has(NO_SEED_PARAM)) return false;
  const value = (params.get(NO_SEED_PARAM) ?? "").trim().toLowerCase();
  return value !== "0" && value !== "false";
}

/**
 * Whether to make the simulated history now: only on a first visit (no arrange run saved, never made or turned off
 * before) and when the address does not ask for `?noseed`.
 */
export function shouldSeed(metas: readonly Pick<RunMeta, "scenario">[], seededBefore: boolean, search: string): boolean {
  return !seededBefore && !noSeedAsked(search) && !metas.some((m) => arrangementOf(m));
}

/**
 * A simulated pipeline run: the simulated history a first visit gets, or a later "Arrange now" (both are named
 * "<arrangement> · pipeline <n>"). A received request, an opened file or a destroy run is not one.
 */
export function isSimulatedHistory(meta: Pick<RunMeta, "scenario" | "source" | "settings">): boolean {
  return meta.source === "simulated" && !!arrangementOf(meta) && meta.settings?.pipeline !== undefined;
}

/** The reuse most of an arrangement's steps have, for the table. */
export function mainReuse(resolved: Resolved): Reuse {
  const counts = new Map<Reuse, number>();
  for (const n of resolved.nodes) if (n.kind) counts.set(n.reuse, (counts.get(n.reuse) ?? 0) + 1);
  let best: Reuse = "test";
  for (const r of REUSE_SCOPES) if ((counts.get(r) ?? 0) >= (counts.get(best) ?? 0) && counts.get(r)) best = r;
  return best;
}

export type Tone = "neutral" | "good" | "warning" | "bad" | "info" | "muted";

export interface Health {
  tone: Tone;
  word: string;
  detail: string;
}

/** A run is slow above this. */
export const SLOW_MS = 30_000;

export interface ArrangementStats {
  arrangement: Arrangement;
  resolved: Resolved;
  /** How many resources one arrange run makes or finds. */
  resources: number;
  reuse: Reuse;
  /** Its runs, oldest first. */
  runs: RunMeta[];
  /** The last ten runs' times. */
  last10: number[];
  timeMs?: number;
  health: Health;
}

export function health(runs: readonly RunMeta[]): Health {
  if (!runs.length) return { tone: "muted", word: "Not run yet", detail: "Arrange it once to see its time" };
  const last = runs[runs.length - 1];
  const recent = runs.slice(-20);
  const failed = recent.filter((r) => r.summary.failed > 0).length;
  if (last.summary.failed > 0) return { tone: "bad", word: "Failed", detail: `the last run failed · ${failed} of ${recent.length} failed` };
  if (failed > 0) return { tone: "warning", word: `Flaky · ${failed} of ${recent.length}`, detail: `${failed} of the last ${recent.length} runs had a step that failed` };
  if (last.summary.makespanMs > SLOW_MS) return { tone: "warning", word: "Slow", detail: `over ${SLOW_MS / 1000} s` };
  return { tone: "good", word: "Healthy", detail: `no failures in the last ${recent.length} runs` };
}

export function arrangementStats(arrangement: Arrangement, blocks: readonly Block[], metas: readonly RunMeta[]): ArrangementStats {
  const resolved = resolve(arrangement, blocks);
  const runs = metas.filter((m) => arrangementOf(m) === arrangement.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const resources = resolved.errors.length ? 0 : resolved.nodes.reduce((sum, n) => sum + (n.kind ? n.count : 0), 0);
  return {
    arrangement,
    resolved,
    resources,
    reuse: mainReuse(resolved),
    runs,
    last10: runs.slice(-10).map((r) => r.summary.makespanMs),
    timeMs: runs.length ? runs[runs.length - 1].summary.makespanMs : undefined,
    health: health(runs),
  };
}

export interface PipelinePoint {
  pipeline: number;
  /** Arranging for every arrangement: each one's run in this pipeline, or its last earlier run. */
  totalMs: number;
  at: string;
  /** Blueprint changes that took effect in this pipeline. */
  markers: string[];
}

/** Arrange time per pipeline over the saved arrange runs, with a marker where a blueprint changed. */
export function pipelineSeries(arrangements: readonly Arrangement[], metas: readonly RunMeta[]): PipelinePoint[] {
  const byPipeline = new Map<number, RunMeta[]>();
  for (const m of metas) {
    if (!arrangementOf(m) || m.settings?.pipeline === undefined) continue;
    const list = byPipeline.get(m.settings.pipeline) ?? [];
    list.push(m);
    byPipeline.set(m.settings.pipeline, list);
  }
  const last = new Map<string, number>();
  const revision = new Map<string, number>();
  const points: PipelinePoint[] = [];
  for (const p of [...byPipeline.keys()].sort((a, b) => a - b)) {
    const runs = byPipeline.get(p)!.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const markers: string[] = [];
    for (const r of runs) {
      const id = arrangementOf(r)!;
      last.set(id, r.summary.makespanMs);
      const rev = r.settings?.revision;
      if (rev !== undefined && revision.has(id) && revision.get(id) !== rev) {
        const a = arrangements.find((x) => x.id === id);
        const note = a?.changes?.find((c) => c.revision === rev)?.note ?? `revision ${rev}`;
        markers.push(note);
      }
      if (rev !== undefined) revision.set(id, rev);
    }
    const totalMs = [...last.entries()].filter(([id]) => arrangements.some((a) => a.id === id)).reduce((s, [, ms]) => s + ms, 0);
    points.push({ pipeline: p, totalMs, at: runs[runs.length - 1].createdAt, markers });
  }
  return points;
}

/** The newest saved run of each arrangement. */
export function latestRuns(metas: readonly RunMeta[]): Map<string, RunMeta> {
  const latest = new Map<string, RunMeta>();
  for (const m of metas) {
    const id = arrangementOf(m);
    if (!id) continue;
    const seen = latest.get(id);
    if (!seen || m.createdAt > seen.createdAt) latest.set(id, m);
  }
  return latest;
}
