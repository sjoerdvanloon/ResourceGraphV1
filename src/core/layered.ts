// The layered (hierarchical) layout: one column per layer of kinds, left to right, so the reading order follows the
// order of creation (users → groups and teams → case types → cases). Pure and deterministic: the same graph gives
// the same picture. Rules:
// - A "link" kind is a resource that only joins two others (a membership joins a user and a group, a permission a group
//   and a case type): every resource of the kind depends on exactly two resources and nothing depends on it. Links are
//   drawn as edges between the two, not as nodes.
// - The other kinds get a layer by the longest path in the graph of kinds (A before B when a B needs an A, when a link
//   joins an A to a B, or when an A is a B's parent). Cycles are broken in the order the kinds were first seen.
// - Inside a layer the nodes are grouped by kind and sorted by the average height of their neighbours to the left
//   (fewer crossings), then by discovery order. A tall layer wraps into several columns.
// - A collapsed kind becomes one node with a count; its edges are merged.
import type { ResourceState } from "./events.ts";

export interface LayeredInputNode {
  id: string;
  kind: string;
  label: string;
  state: ResourceState;
}

export interface LayeredInputEdge {
  from: string;
  to: string;
  /** `depends`: `from` needs `to`. `child`: `from` is the parent of `to`. */
  kind: "depends" | "child";
}

export interface LayeredNode {
  id: string;
  kind: string;
  label: string;
  state: ResourceState;
  x: number;
  y: number;
  layer: number;
  /** For a collapsed kind: how many resources it stands for, and how many per state. */
  count?: number;
  states?: Record<ResourceState, number>;
}

export interface LayeredEdge {
  id: string;
  /** Left (earlier layer) end. */
  from: string;
  to: string;
  kind: "link" | "depends" | "child";
  /** For a link: the resource the edge stands for (a membership, a permission). */
  resource?: string;
  state?: ResourceState;
  /** Merged edges of a collapsed kind: how many there are. */
  count?: number;
}

export interface LayeredLayout {
  nodes: LayeredNode[];
  edges: LayeredEdge[];
  /** Kinds per layer, left to right. */
  layers: string[][];
  linkKinds: string[];
  /** Kinds that exist, in order of first appearance (for the collapse controls). */
  kinds: string[];
  width: number;
  height: number;
}

export interface LayeredOptions {
  collapsed?: ReadonlySet<string>;
  /** Nodes per column before a layer wraps into another column; by default chosen to suit `aspect`. */
  maxPerColumn?: number;
  /** Width / height the picture should come close to (the screen's), when `maxPerColumn` is not given. */
  aspect?: number;
  rowGap?: number;
  columnGap?: number;
  layerGap?: number;
}

const STATE_ORDER: ResourceState[] = ["failed", "deleting", "in_progress", "pending", "done", "deleted"];

export function collapsedId(kind: string): string {
  return `kind:${kind}`;
}

/** The state a group of resources shows: failed wins, then in progress, then pending; done only when all are. */
export function worstState(states: Record<ResourceState, number>): ResourceState {
  return STATE_ORDER.find((s) => states[s] > 0) ?? "done";
}

export function layeredLayout(
  inputNodes: readonly LayeredInputNode[],
  inputEdges: readonly LayeredInputEdge[],
  options: LayeredOptions = {},
): LayeredLayout {
  const collapsed = options.collapsed ?? new Set<string>();
  const rowGap = options.rowGap ?? 26;
  const columnGap = options.columnGap ?? 230;
  const layerGap = options.layerGap ?? 300;

  const byId = new Map<string, LayeredInputNode>();
  const order = new Map<string, number>();
  const kinds: string[] = [];
  for (const n of inputNodes) {
    if (byId.has(n.id)) continue;
    byId.set(n.id, n);
    order.set(n.id, order.size);
    if (!kinds.includes(n.kind)) kinds.push(n.kind);
  }

  // Dependencies per resource, and who depends on it.
  const needs = new Map<string, string[]>();
  const needed = new Set<string>();
  const children: [string, string][] = [];
  for (const e of inputEdges) {
    if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue;
    if (e.kind === "depends") {
      const list = needs.get(e.from);
      if (list) {
        if (!list.includes(e.to)) list.push(e.to);
      } else needs.set(e.from, [e.to]);
      needed.add(e.to);
    } else children.push([e.from, e.to]);
  }

  // Link kinds.
  const membersOf = new Map<string, LayeredInputNode[]>();
  for (const n of byId.values()) {
    const list = membersOf.get(n.kind);
    if (list) list.push(n);
    else membersOf.set(n.kind, [n]);
  }
  const linkKinds = kinds.filter((kind) =>
    (membersOf.get(kind) ?? []).every((n) => (needs.get(n.id)?.length ?? 0) === 2 && !needed.has(n.id)),
  );
  // A link must join two nodes, not other links.
  const isLink = (id: string) => linkKinds.includes(byId.get(id)?.kind ?? "");
  for (const kind of [...linkKinds]) {
    const ok = (membersOf.get(kind) ?? []).every((n) => (needs.get(n.id) ?? []).every((d) => !isLink(d)));
    if (!ok) linkKinds.splice(linkKinds.indexOf(kind), 1);
  }
  const linkSet = new Set(linkKinds);

  // The graph of kinds: before[B] = kinds that come before B.
  const before = new Map<string, Set<string>>();
  const addKindEdge = (a: string, b: string) => {
    if (a === b || linkSet.has(a) || linkSet.has(b)) return;
    const set = before.get(b);
    if (set) set.add(a);
    else before.set(b, new Set([a]));
  };
  for (const [id, deps] of needs) {
    const n = byId.get(id) as LayeredInputNode;
    if (linkSet.has(n.kind)) {
      const [a, b] = deps.map((d) => byId.get(d)?.kind ?? "");
      addKindEdge(a, b);
    } else for (const d of deps) addKindEdge(byId.get(d)?.kind ?? "", n.kind);
  }
  for (const [p, c] of children) addKindEdge(byId.get(p)?.kind ?? "", byId.get(c)?.kind ?? "");

  // Longest path, cycles broken by first appearance: an edge from a kind still being visited is ignored.
  const layerOf = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (kind: string): number => {
    const known = layerOf.get(kind);
    if (known !== undefined) return known;
    visiting.add(kind);
    let layer = 0;
    for (const prev of [...(before.get(kind) ?? [])].sort((a, b) => kinds.indexOf(a) - kinds.indexOf(b)))
      if (!visiting.has(prev)) layer = Math.max(layer, visit(prev) + 1);
    visiting.delete(kind);
    layerOf.set(kind, layer);
    return layer;
  };
  const nodeKinds = kinds.filter((k) => !linkSet.has(k));
  for (const kind of nodeKinds) visit(kind);
  // Close the gaps left by kinds that are not there.
  const used = [...new Set(nodeKinds.map((k) => layerOf.get(k) as number))].sort((a, b) => a - b);
  const layers: string[][] = used.map((l) => nodeKinds.filter((k) => layerOf.get(k) === l));
  const layerIndex = new Map<string, number>();
  layers.forEach((list, i) => list.forEach((k) => layerIndex.set(k, i)));

  // Nodes, with collapsed kinds merged.
  const nodeFor = (id: string): string => {
    const n = byId.get(id) as LayeredInputNode;
    return collapsed.has(n.kind) ? collapsedId(n.kind) : id;
  };
  const nodes = new Map<string, LayeredNode>();
  for (const n of byId.values()) {
    if (linkSet.has(n.kind)) continue;
    const layer = layerIndex.get(n.kind) ?? 0;
    if (collapsed.has(n.kind)) {
      const key = collapsedId(n.kind);
      let group = nodes.get(key);
      if (!group) {
        group = {
          id: key,
          kind: n.kind,
          label: n.kind,
          state: "done",
          x: 0,
          y: 0,
          layer,
          count: 0,
          states: { pending: 0, in_progress: 0, done: 0, failed: 0, deleting: 0, deleted: 0 },
        };
        nodes.set(key, group);
        order.set(key, order.get(n.id) as number);
      }
      group.count = (group.count ?? 0) + 1;
      (group.states as Record<ResourceState, number>)[n.state]++;
      continue;
    }
    nodes.set(n.id, { id: n.id, kind: n.kind, label: n.label, state: n.state, x: 0, y: 0, layer });
  }
  for (const group of nodes.values()) {
    if (group.states) {
      group.state = worstState(group.states);
      const failed = group.states.failed ? `, ${group.states.failed} failed` : "";
      group.label = `${group.kind} ×${group.count}${failed}`;
    }
  }

  // Edges, left end first.
  const edges = new Map<string, LayeredEdge>();
  const addEdge = (a: string, b: string, kind: LayeredEdge["kind"], resource?: LayeredInputNode) => {
    const na = nodes.get(nodeFor(a));
    const nb = nodes.get(nodeFor(b));
    if (!na || !nb || na.id === nb.id) return;
    const [from, to] = na.layer <= nb.layer ? [na, nb] : [nb, na];
    const merged = na.count !== undefined || nb.count !== undefined;
    const id = merged || !resource ? `${kind}:${from.id}->${to.id}` : `link:${resource.id}`;
    const existing = edges.get(id);
    if (existing) {
      existing.count = (existing.count ?? 1) + 1;
      return;
    }
    const edge: LayeredEdge = { id, from: from.id, to: to.id, kind };
    if (resource && !merged) {
      edge.resource = resource.id;
      edge.state = resource.state;
    }
    edges.set(id, edge);
  };
  for (const [id, deps] of needs) {
    const n = byId.get(id) as LayeredInputNode;
    if (linkSet.has(n.kind)) addEdge(deps[0], deps[1], "link", n);
    else for (const d of deps) addEdge(id, d, "depends");
  }
  for (const [p, c] of children) {
    if (isLink(p) || isLink(c)) continue;
    // A child that also depends on its parent already has that edge.
    if (needs.get(c)?.includes(p)) continue;
    addEdge(p, c, "child");
  }

  // Neighbours to the left, for ordering.
  const left = new Map<string, string[]>();
  for (const e of edges.values()) {
    const a = nodes.get(e.from) as LayeredNode;
    const b = nodes.get(e.to) as LayeredNode;
    if (a.layer === b.layer) continue;
    const list = left.get(b.id);
    if (list) list.push(a.id);
    else left.set(b.id, [a.id]);
  }

  // Rows per layer (an empty row between kinds), then the column height that suits the aspect best.
  const rowsPerLayer = layers.map((_, l) => {
    const inLayer = [...nodes.values()].filter((n) => n.layer === l);
    return inLayer.length + Math.max(0, new Set(inLayer.map((n) => n.kind)).size - 1);
  });
  const maxPerColumn = options.maxPerColumn ?? bestColumnHeight(rowsPerLayer, options.aspect ?? 1.6, rowGap, columnGap, layerGap);

  // Place layer by layer.
  let x = 0;
  let height = 0;
  for (let l = 0; l < layers.length; l++) {
    const inLayer = [...nodes.values()].filter((n) => n.layer === l);
    const kindRank = (k: string) => layers[l].indexOf(k);
    const bary = new Map<string, number>();
    for (const n of inLayer) {
      const ys = (left.get(n.id) ?? []).map((id) => nodes.get(id)?.y ?? 0);
      bary.set(n.id, ys.length ? ys.reduce((s, v) => s + v, 0) / ys.length : Number.NaN);
    }
    inLayer.sort((a, b) => {
      const k = kindRank(a.kind) - kindRank(b.kind);
      if (k) return k;
      const ba = bary.get(a.id) as number;
      const bb = bary.get(b.id) as number;
      if (!Number.isNaN(ba) && !Number.isNaN(bb) && ba !== bb) return ba - bb;
      if (Number.isNaN(ba) !== Number.isNaN(bb)) return Number.isNaN(ba) ? 1 : -1;
      return (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);
    });
    // Rows, with an empty row between kinds; then wrap into columns.
    const rows: (LayeredNode | null)[] = [];
    inLayer.forEach((n, i) => {
      if (i > 0 && inLayer[i - 1].kind !== n.kind) rows.push(null);
      rows.push(n);
    });
    const columns = Math.max(1, Math.ceil(rows.length / maxPerColumn));
    const perColumn = Math.ceil(rows.length / columns);
    for (let i = 0; i < rows.length; i++) {
      const n = rows[i];
      if (!n) continue;
      const column = Math.floor(i / perColumn);
      const row = i % perColumn;
      n.x = x + column * columnGap;
      n.y = (row - (perColumn - 1) / 2) * rowGap;
    }
    height = Math.max(height, perColumn * rowGap);
    x += (columns - 1) * columnGap + layerGap;
  }

  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    layers,
    linkKinds,
    kinds,
    width: Math.max(0, x - layerGap),
    height,
  };
}

/** The column height (in rows, at least 12) whose picture comes closest to `aspect` (width / height). */
function bestColumnHeight(rows: number[], aspect: number, rowGap: number, columnGap: number, layerGap: number): number {
  const tallest = Math.max(1, ...rows);
  let best = tallest;
  let bestScore = Infinity;
  for (let h = Math.min(12, tallest); h <= tallest; h++) {
    let width = columnGap;
    rows.forEach((n, i) => {
      width += (Math.max(1, Math.ceil(n / h)) - 1) * columnGap + (i ? layerGap : 0);
    });
    const height = Math.max(h, 4) * rowGap;
    const score = Math.abs(Math.log(width / height / aspect));
    if (score < bestScore - 1e-9) {
      bestScore = score;
      best = h;
    }
  }
  return Math.max(best, Math.min(12, tallest));
}
