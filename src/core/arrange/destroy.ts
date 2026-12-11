// Simulates a destroy run against the simulated test API: the resources a destroy request names are deleted in waves,
// deepest first (actors and cases, then permissions and memberships, then case types, teams, groups and users), with a
// limit on calls at once, latency per kind, failures and retries. It writes the same event format as an arrange run:
// the graph starts full (every resource "done") and empties as the delete calls finish (deleting, then deleted).
import { CASE_KINDS, type KindDef } from "./blueprint.ts";
import type { DestroyPlan, DestroyResource } from "./contract.ts";
import type { GraphEvent } from "../events.ts";
import { mulberry32 } from "../rng.ts";

/** Deleting is quicker than creating. */
export const DELETE_FACTOR = 0.6;

export interface DestroySimOptions {
  seed?: number;
  concurrency?: number;
  /** Chance that one attempt fails, per resource or for all. */
  failureRate?: number | ((r: DestroyResource) => number);
  retries?: number;
  kinds?: readonly KindDef[];
  t0?: number;
  name?: string;
  /** The request id, for `run.info`. */
  request?: string;
  /**
   * The arrange run's events: the destroy starts from the same graph (same ids, parents and links), so what was made
   * visibly goes and what was reused stays.
   */
  from?: readonly GraphEvent[];
}

export interface DestroySimResult {
  events: GraphEvent[];
  makespanMs: number;
  failed: number;
}

export function simulateDestroy(plan: DestroyPlan, options: DestroySimOptions = {}): DestroySimResult {
  const kinds = options.kinds ?? CASE_KINDS;
  const rng = mulberry32((options.seed ?? 1) * 6_151 + 29);
  const t0 = options.t0 ?? 0;
  const concurrency = Math.max(1, options.concurrency ?? plan.arrangement?.concurrency ?? 8);
  const retries = Math.max(0, options.retries ?? 2);
  const rate = (r: DestroyResource) => (typeof options.failureRate === "function" ? options.failureRate(r) : (options.failureRate ?? 0.01));
  const events: GraphEvent[] = [];
  events.push({
    event: "run.info",
    ts: t0,
    name: options.name ?? `Destroy ${plan.arrangement?.name ?? `${plan.resources.length} resources`}`,
    source: "simulated",
    concurrency,
    action: "destroy",
    arrangement: plan.arrangement?.id,
    suite: plan.arrangement?.suite,
    revision: plan.arrangement?.revision,
    request: options.request,
  });

  // The graph as it is before anything is deleted.
  const targets = new Set(plan.resources.map((r) => r.key));
  if (options.from?.length) {
    for (const e of options.from)
      if (e.event === "resource.discovered") events.push({ ...e, ts: t0, state: "done" });
      else if (e.event === "edge.added") events.push({ ...e, ts: t0 });
  }
  const shown = new Set(events.flatMap((e) => (e.event === "resource.discovered" ? [e.id] : [])));
  for (const r of plan.resources) {
    if (shown.has(r.key)) continue;
    const parent = r.needs?.find((k) => targets.has(k) || shown.has(k));
    events.push({ event: "resource.discovered", ts: t0, id: r.key, type: r.kind, label: r.name, parent, state: "done" });
    shown.add(r.key);
  }

  const slots = Array.from({ length: concurrency }, () => t0);
  let waveStart = t0;
  let calls = 0;
  let steps = 0;
  let failed = 0;
  let end = t0;
  plan.waves.forEach((wave, w) => {
    let waveEnd = waveStart;
    const byKind = new Map<string, DestroyResource[]>();
    for (const r of wave) byKind.set(r.kind, [...(byKind.get(r.kind) ?? []), r]);
    for (const [kind, list] of byKind) {
      const def = kinds.find((k) => k.kind === kind);
      const step = `d${++steps}`;
      const operation = `delete${kind}`;
      const collection = def?.collection ?? kind;
      events.push({ event: "step.started", ts: waveStart, step, operation, collection, label: `Delete ${kind === "CaseType" ? "case types" : `${kind.toLowerCase()}s`}` });
      let stepEnd = waveStart;
      for (const r of list) {
        events.push({ event: "resource.ready", ts: waveStart, id: r.key });
        // The slot that frees first takes the next call.
        let slot = 0;
        for (let i = 1; i < slots.length; i++) if (slots[i] < slots[slot]) slot = i;
        let at = Math.max(waveStart, slots[slot]);
        const call = `x${++calls}`;
        const node = r.node ? plan.resolved?.byId.get(r.node) : undefined;
        events.push({
          event: "call.started",
          ts: at,
          call,
          resource: r.key,
          label: r.name,
          operation,
          collection,
          step,
          action: "delete",
          attrs: { node: r.node ?? kind, kind, wave: String(node?.wave ?? plan.waves.length - w) },
        });
        let ok = false;
        let error = "";
        for (let attempt = 0; attempt <= retries; attempt++) {
          const latency = (def?.latencyMs ?? 300) * DELETE_FACTOR * (0.7 + rng() * 0.6);
          at += latency;
          if (rng() >= rate(r)) {
            ok = true;
            break;
          }
          error = rng() < 0.5 ? "HTTP 409: still in use" : "timeout";
          if (attempt < retries) events.push({ event: "call.retried", ts: at, call, attempt: attempt + 2, error });
        }
        events.push(ok ? { event: "call.succeeded", ts: at, call } : { event: "call.failed", ts: at, call, error });
        events.push({ event: "arrange.item", ts: at, key: r.key, node: r.node ?? kind, kind, name: r.name ?? r.key, externalId: r.externalId, action: ok ? "deleted" : "failed" });
        if (!ok) failed++;
        slots[slot] = at;
        stepEnd = Math.max(stepEnd, at);
      }
      events.push({ event: "step.ended", ts: stepEnd, step });
      waveEnd = Math.max(waveEnd, stepEnd);
    }
    // The next wave starts when this one is done: what a resource belongs to goes after it.
    waveStart = waveEnd;
    for (let i = 0; i < slots.length; i++) slots[i] = Math.max(slots[i], waveStart);
    end = Math.max(end, waveEnd);
  });
  events.sort((a, b) => a.ts - b.ts);
  return { events, makespanMs: end - t0, failed };
}
