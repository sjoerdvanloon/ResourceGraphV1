// Insights: which steps fail now and then, and what would make arranging faster. Every suggestion is worked out by
// replaying the recorded runs with the change (their own call times, exactly), not guessed: the saving is the replay
// without the change minus the replay with it.
import type { GraphEvent } from "../events.ts";
import { CASE_KINDS, expand, resolve, type Arrangement, type Block, type ResolvedNode } from "./blueprint.ts";
import { emptyEnv, recorded, recordedActions, SimEnvironment, simulateArrangement, type ArrangeSimOptions, type Recorded } from "./simulate.ts";

/** A recorded arrange run: its arrangement and events. */
export interface RecordedRun {
  arrangement: string;
  events: readonly GraphEvent[];
}

export interface FlakyStep {
  arrangement: string;
  node: string;
  label: string;
  /** Runs that had this step. */
  runs: number;
  /** Runs in which one of its calls was retried or failed. */
  troubled: number;
  rate: number;
  /** The most common error. */
  error: string;
}

/** Steps whose calls were retried or failed, per arrangement, worst first. */
export function flakySteps(arrangements: readonly Arrangement[], blocks: readonly Block[], runs: readonly RecordedRun[]): FlakyStep[] {
  const stats = new Map<string, { runs: number; troubled: number; errors: Map<string, number> }>();
  for (const run of runs) {
    const nodeOfCall = new Map<string, string>();
    const seen = new Set<string>();
    const troubled = new Set<string>();
    for (const e of run.events) {
      if (e.event === "call.started" && e.attrs?.node) {
        nodeOfCall.set(e.call, e.attrs.node);
        seen.add(e.attrs.node);
      } else if (e.event === "call.retried" || e.event === "call.failed") {
        const node = nodeOfCall.get(e.call);
        if (!node) continue;
        troubled.add(node);
        const key = `${run.arrangement}|${node}`;
        const s = stats.get(key) ?? { runs: 0, troubled: 0, errors: new Map() };
        const error = e.error ?? "error";
        s.errors.set(error, (s.errors.get(error) ?? 0) + 1);
        stats.set(key, s);
      }
    }
    for (const node of seen) {
      const key = `${run.arrangement}|${node}`;
      const s = stats.get(key) ?? { runs: 0, troubled: 0, errors: new Map() };
      s.runs++;
      if (troubled.has(node)) s.troubled++;
      stats.set(key, s);
    }
  }
  const out: FlakyStep[] = [];
  for (const [key, s] of stats) {
    if (!s.troubled) continue;
    const [arrangement, node] = key.split("|");
    const a = arrangements.find((x) => x.id === arrangement);
    const label = a ? (resolve(a, blocks).byId.get(node)?.label ?? node) : node;
    const error = [...s.errors].sort((x, y) => y[1] - x[1])[0]?.[0] ?? "";
    out.push({ arrangement, node, label, runs: s.runs, troubled: s.troubled, rate: s.troubled / s.runs, error });
  }
  return out.sort((a, b) => b.rate - a.rate || b.troubled - a.troubled);
}

export type SuggestionKind = "share" | "batch" | "startEach" | "concurrency" | "nightly";

export interface Suggestion {
  kind: SuggestionKind;
  title: string;
  /** Where it applies ("Case handling · Leave request, handled by a team"). */
  where: string;
  effort: "Small" | "Medium";
  /** How much less arranging one pipeline takes, worked out by replay. */
  savingMs: number;
  detail: string;
  risk: string;
  /** The arrangement and node to open in the blueprint. */
  arrangement: string;
  node?: string;
}

interface Replayable {
  arrangement: Arrangement;
  rec: Recorded;
}

const BATCH = 6;
const MIN_SAVING_MS = 50;

function secs(ms: number): string {
  return ms >= 10_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 1000).toFixed(1)} s`;
}

/** One arrangement's replayed time, with its recorded actions, optionally changed. */
function replayOne(r: Replayable, blocks: readonly Block[], change: Partial<ArrangeSimOptions> = {}): number {
  const resolved = resolve(r.arrangement, blocks);
  for (const n of resolved.nodes) change.tweak?.(n);
  const actions = change.actions ?? recordedActions(expand(resolved), r.rec, resolved);
  return simulateArrangement(r.arrangement, blocks, { replay: r.rec, actions, concurrency: r.rec.concurrency, ...change }).makespanMs;
}

/** A whole pipeline replayed in order in one fresh environment, so what one arrangement keeps, the next can find. */
function replayPipeline(list: readonly Replayable[], blocks: readonly Block[], tweak?: (a: Arrangement, n: ResolvedNode) => void): number {
  const state = emptyEnv();
  let total = 0;
  for (const r of list) {
    const env = new SimEnvironment(state, r.arrangement.suite);
    total += simulateArrangement(r.arrangement, blocks, { replay: r.rec, env, concurrency: r.rec.concurrency, tweak: tweak ? (n) => tweak(r.arrangement, n) : undefined }).makespanMs;
  }
  return total;
}

/**
 * Suggestions from the newest recorded run of each arrangement (in the order they ran), biggest saving first:
 * share a block per pipeline, batch a step, start dependants per item, raise concurrency, arrange nightly.
 */
export function suggestions(arrangements: readonly Arrangement[], blocks: readonly Block[], latest: readonly RecordedRun[]): Suggestion[] {
  const list: Replayable[] = [];
  for (const run of latest) {
    const arrangement = arrangements.find((a) => a.id === run.arrangement);
    if (!arrangement || resolve(arrangement, blocks).errors.length) continue;
    list.push({ arrangement, rec: recorded(run.events) });
  }
  if (!list.length) return [];
  const out: Suggestion[] = [];
  const base = new Map(list.map((r) => [r.arrangement.id, replayOne(r, blocks)]));
  const batchable = new Set(CASE_KINDS.filter((k) => k.batchable).map((k) => k.kind));

  // Share a block per pipeline instead of per suite.
  const basePipeline = replayPipeline(list, blocks);
  const sharedBlocks = new Map<string, { label: string; users: Set<string>; suites: Set<string> }>();
  for (const r of list)
    for (const n of resolve(r.arrangement, blocks).nodes)
      if (n.kind && n.block && n.reuse === "suite" && !n.parent?.length) {
        const s = sharedBlocks.get(n.block) ?? { label: n.label, users: new Set(), suites: new Set() };
        s.users.add(r.arrangement.id);
        s.suites.add(r.arrangement.suite);
        sharedBlocks.set(n.block, s);
      }
  for (const [blockId, s] of sharedBlocks) {
    const allUsers = list.filter((r) => resolve(r.arrangement, blocks).nodes.some((n) => n.block === blockId)).map((r) => r.arrangement);
    if (allUsers.length < 2) continue;
    const variant = replayPipeline(list, blocks, (_a, n) => {
      if (n.block === blockId && n.reuse === "suite") {
        n.reuse = "pipeline";
        if (n.ifExists === "new") n.ifExists = "reuse";
      }
    });
    const saving = basePipeline - variant;
    if (saving < MIN_SAVING_MS) continue;
    const first = allUsers[0];
    out.push({
      kind: "share",
      title: `Share ${s.label} per pipeline instead of per suite`,
      where: `${allUsers.length} arrangements in ${new Set(allUsers.map((a) => a.suite)).size} suites`,
      effort: "Small",
      savingMs: saving,
      detail: `${s.label} is made once per suite now. Made once per pipeline, the other suites find it by name instead of making it again (replayed over the last pipeline: ${secs(basePipeline)} → ${secs(variant)}).`,
      risk: `Every suite then shares the same ${s.label.toLowerCase()}; a test that changes one of them affects tests in other suites.`,
      arrangement: first.id,
      node: resolve(first, blocks).nodes.find((n) => n.block === blockId && !n.parent)?.id,
    });
  }

  for (const r of list) {
    const a = r.arrangement;
    const resolved = resolve(a, blocks);
    const before = base.get(a.id)!;
    const where = `${a.suite} · ${a.name}`;

    // Batch a step: the biggest saving among the steps that can be batched.
    let bestBatch: { node: ResolvedNode; saving: number } | null = null;
    for (const n of resolved.nodes) {
      if (!n.kind || !batchable.has(n.kind) || n.count < BATCH || n.batch > 1) continue;
      const after = replayOne(r, blocks, { tweak: (x) => x.id === n.id && (x.batch = BATCH) });
      if (!bestBatch || before - after > bestBatch.saving) bestBatch = { node: n, saving: before - after };
    }
    if (bestBatch && bestBatch.saving >= MIN_SAVING_MS)
      out.push({
        kind: "batch",
        title: `Make ${bestBatch.node.label.toLowerCase()} in batches of ${BATCH}`,
        where,
        effort: "Small",
        savingMs: bestBatch.saving,
        detail: `${bestBatch.node.count} ${bestBatch.node.label.toLowerCase()} are made one call each. The API can make several in one call; in batches of ${BATCH} that is ${Math.ceil(bestBatch.node.count / BATCH)} calls (replayed: ${secs(before)} → ${secs(before - bestBatch.saving)}).`,
        risk: `One failing call fails all ${BATCH} items in it, and a retry takes longer.`,
        arrangement: a.id,
        node: bestBatch.node.id,
      });

    // Start dependants per item instead of per wave.
    const perWave = resolved.nodes.filter((n) => n.kind && n.parent && !n.startEach && (resolved.byId.get(n.parent)?.count ?? 0) > 1);
    if (perWave.length) {
      const ids = new Set(perWave.map((n) => n.id));
      const after = replayOne(r, blocks, { tweak: (x) => ids.has(x.id) && (x.startEach = true) });
      if (before - after >= MIN_SAVING_MS)
        out.push({
          kind: "startEach",
          title: `Start ${perWave.map((n) => n.label.toLowerCase()).join(" and ")} per item, not per wave`,
          where,
          effort: "Small",
          savingMs: before - after,
          detail: `${perWave.map((n) => n.label).join(" and ")} wait until every item above them exists. Each only needs its own item, so it can start as soon as that one is made (replayed: ${secs(before)} → ${secs(after)}).`,
          risk: "Only safe when each item needs nothing but its own parent; the steps view then shows more overlap.",
          arrangement: a.id,
          node: perWave[0].id,
        });
    }

    // Arrange nightly: everything is shared per pipeline, so a nightly run can make it and pipelines only look it up.
    const kinds = resolved.nodes.filter((n) => n.kind);
    if (kinds.length && kinds.every((n) => n.reuse === "pipeline")) {
      const lookups = new Map(expand(resolved).map((i) => [i.key, "lookup" as const]));
      const after = replayOne(r, blocks, { actions: lookups });
      if (before - after >= MIN_SAVING_MS)
        out.push({
          kind: "nightly",
          title: `Make ${a.name} once a night`,
          where,
          effort: "Medium",
          savingMs: before - after,
          detail: `Everything in it is shared per pipeline. Arranged by a nightly run instead, a pipeline only looks its ${expand(resolved).length} items up (replayed: ${secs(before)} → ${secs(after)}).`,
          risk: "The data is up to a day old, and a test that changes it breaks the tests that run after it until the next night.",
          arrangement: a.id,
        });
    }
  }

  // Raise concurrency, for every arrangement at once.
  const concurrency = Math.max(...list.map((r) => r.rec.concurrency ?? r.arrangement.concurrency ?? 8));
  const higher = Math.ceil(concurrency * 1.5);
  let saving = 0;
  for (const r of list) saving += base.get(r.arrangement.id)! - replayOne(r, blocks, { concurrency: higher });
  if (saving >= MIN_SAVING_MS)
    out.push({
      kind: "concurrency",
      title: `Raise concurrency from ${concurrency} to ${higher}`,
      where: "All arrangements",
      effort: "Small",
      savingMs: saving,
      detail: `${higher} calls at once instead of ${concurrency}, replayed with the same call times for every arrangement.`,
      risk: "The test API may answer 429 Too Many Requests more often; a busy API also gets slower per call, which the replay does not show.",
      arrangement: list[0].arrangement.id,
    });

  return out.sort((a, b) => b.savingMs - a.savingMs);
}

/** The sentence above the Arrangements table. */
export function topSentence(totalMs: number, best: Suggestion | undefined): string {
  const start = `Arranging takes ${secs(totalMs)} of every pipeline run.`;
  if (!best) return start;
  return `${start} ${best.title.replace(/^./, (c) => c.toUpperCase())} would save about ${secs(best.savingMs)}.`;
}

export { secs as seconds };
