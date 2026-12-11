// Expected time for a blueprint as it is now: the newest recorded run of the arrangement replayed with the current
// blueprint (recorded call times; a node without history takes its kind's typical time). Per node: calls, p95 of a
// call, and the part of the run it spans.
import type { GraphEvent } from "../events.ts";
import { expand, resolve, type Arrangement, type Block } from "./blueprint.ts";
import { recorded, recordedActions, simulateArrangement } from "./simulate.ts";

export interface NodeEstimate {
  calls: number;
  items: number;
  /** p95 of one call. */
  p95Ms: number;
  /** From its first call's start to its last call's end. */
  spanMs: number;
  /** From recorded calls (true) or the kind's typical time (false). */
  fromHistory: boolean;
}

export interface Estimate {
  totalMs: number;
  waves: number;
  resources: number;
  nodes: Map<string, NodeEstimate>;
  /** The node whose calls end last: what the run waits for. */
  slowest?: string;
}

function p95(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}

/** Undefined when the blueprint has errors. `history` is the newest recorded run's events, when there is one. */
export function estimate(arrangement: Arrangement, blocks: readonly Block[], history?: readonly GraphEvent[]): Estimate | undefined {
  const resolved = resolve(arrangement, blocks);
  if (resolved.errors.length) return undefined;
  const items = expand(resolved);
  const rec = history ? recorded(history) : { durations: new Map(), actions: new Map() };
  const seen = new Set([...rec.durations.keys()].map((k) => k.slice(0, k.lastIndexOf("#"))));
  const result = simulateArrangement(arrangement, blocks, { replay: rec, actions: recordedActions(items, rec, resolved), seed: 1 });
  const nodeOfCall = new Map<string, string>();
  const starts = new Map<string, number>();
  const per = new Map<string, { calls: number; durations: number[]; first: number; last: number }>();
  for (const e of result.events) {
    if (e.event === "call.started" && e.attrs?.node) {
      nodeOfCall.set(e.call, e.attrs.node);
      starts.set(e.call, e.ts);
      const s = per.get(e.attrs.node) ?? { calls: 0, durations: [], first: e.ts, last: e.ts };
      s.calls++;
      s.first = Math.min(s.first, e.ts);
      per.set(e.attrs.node, s);
    } else if (e.event === "call.succeeded" || e.event === "call.failed") {
      const node = nodeOfCall.get(e.call);
      const s = node ? per.get(node) : undefined;
      if (!s) continue;
      s.durations.push(e.ts - starts.get(e.call)!);
      s.last = Math.max(s.last, e.ts);
    }
  }
  const nodes = new Map<string, NodeEstimate>();
  let slowest: string | undefined;
  let latest = -1;
  for (const n of resolved.nodes) {
    if (!n.kind) continue;
    const s = per.get(n.id);
    nodes.set(n.id, { calls: s?.calls ?? 0, items: n.count, p95Ms: p95(s?.durations ?? []), spanMs: s ? s.last - s.first : 0, fromHistory: seen.has(n.id) });
    if (s && s.last > latest) {
      latest = s.last;
      slowest = n.id;
    }
  }
  return { totalMs: result.makespanMs, waves: resolved.waves, resources: items.length, nodes, slowest };
}
