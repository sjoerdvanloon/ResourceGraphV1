// The hierarchy view: the same resources in layers, left to right (users → groups and teams → case types → cases),
// with links (memberships, permissions) drawn as edges coloured by their state. sigma.js again, on its own graph; the
// layout comes from `src/core/layered.ts` and is recomputed (a few times a second at most) while the run builds up.
import Graph from "graphology";
import Sigma from "sigma";
import type { EdgeDisplayData, NodeDisplayData } from "sigma/types";
import { layeredLayout, type LayeredLayout } from "../core/layered.ts";
import type { GraphStore, ResourceRecord } from "../core/store.ts";
import type { Palette } from "./graph-view.ts";

interface NodeAttrs {
  x: number;
  y: number;
  size: number;
  color: string;
  label: string;
  kind: string;
  count: number;
}

interface EdgeAttrs {
  color: string;
  size: number;
  kind: "link" | "depends" | "child";
  resource: string | null;
}

export interface HierarchyViewOptions {
  onSelect(id: string | null): void;
}

const RELAYOUT_MS = 300;
const ROW_GAP = 26;
const NODE_SIZE = 6;
/** The fit leaves room around the picture (and the last column's labels). */
const FIT_RATIO = 1.15;

export class HierarchyView {
  readonly graph = new Graph<NodeAttrs, EdgeAttrs>({ type: "directed", multi: false, allowSelfLoops: false });
  readonly renderer: Sigma<NodeAttrs, EdgeAttrs>;
  readonly collapsed = new Set<string>();
  #seenKinds = new Set<string>();
  layout: LayeredLayout | null = null;
  #store: GraphStore;
  #palette: Palette;
  #visible: ((r: ResourceRecord) => boolean) | null = null;
  #selected: string | null = null;
  #highlight: Set<string> | null = null;
  #dirty = true;
  #lastLayout = 0;
  #fitted = false;

  constructor(container: HTMLElement, store: GraphStore, palette: Palette, options: HierarchyViewOptions) {
    this.#store = store;
    this.#palette = palette;
    this.renderer = new Sigma(this.graph, container, {
      settings: {
        itemSizesReference: "screen",
        enableEdgeEvents: true,
        renderEdgeLabels: false,
        labelRenderedSizeThreshold: 0,
        labelDensity: 2,
        labelGridCellSize: 24,
        minCameraRatio: 0.01,
        maxCameraRatio: 3,
        stagePadding: 40,
        allowInvalidContainer: true,
      },
      nodeReducer: (key, data) => this.#nodeReducer(key, data),
      edgeReducer: (key, data, attrs) => this.#edgeReducer(key, data, attrs),
    });
    this.renderer.on("clickNode", ({ node }) => {
      if (this.graph.getNodeAttribute(node, "count") === 0) options.onSelect(node);
    });
    this.renderer.on("clickEdge", ({ edge }) => {
      const resource = this.graph.getEdgeAttribute(edge, "resource");
      if (resource) options.onSelect(resource);
    });
    this.renderer.on("clickStage", () => options.onSelect(null));
    this.renderer.on("enterEdge", () => container.classList.add("pointing"));
    this.renderer.on("leaveEdge", () => container.classList.remove("pointing"));
  }

  /** The store changed: lay out again at the next `update`. */
  markDirty(): void {
    this.#dirty = true;
  }

  /** Lays out again if something changed (at most every 300 ms unless `force`); says whether it did. */
  update(force = false): boolean {
    if (!this.#dirty) return false;
    const now = performance.now();
    if (!force && now - this.#lastLayout < RELAYOUT_MS) return false;
    this.#dirty = false;
    this.#lastLayout = now;
    // Every kind starts collapsed into one node with a count; what the person opens stays open.
    for (const kind of this.#store.stats.byType.keys())
      if (!this.#seenKinds.has(kind)) {
        this.#seenKinds.add(kind);
        this.collapsed.add(kind);
      }
    const nodes = [...this.#store.resources.values()].map((r) => ({
      id: r.id,
      kind: r.type,
      label: r.label ?? r.id,
      state: r.state,
    }));
    const edges = [...this.#store.edges.values()].map((e) => ({ from: e.from, to: e.to, kind: e.kind }));
    const { width, height } = this.renderer.getDimensions();
    const aspect = width > 0 && height > 0 ? Math.min(4, Math.max(0.5, width / height)) : 1.6;
    const layout = layeredLayout(nodes, edges, { collapsed: this.collapsed, aspect, rowGap: ROW_GAP });
    this.layout = layout;
    this.#draw(layout);
    this.#labelRule(layout, width, height);
    if (!this.#fitted && layout.nodes.length) {
      this.#fitted = true;
      this.fit(false);
    }
    return true;
  }

  reset(): void {
    this.graph.clear();
    this.layout = null;
    this.#selected = null;
    this.#highlight = null;
    this.#fitted = false;
    this.#dirty = true;
  }

  setCollapsed(kinds: Iterable<string>): void {
    this.collapsed.clear();
    for (const k of kinds) this.collapsed.add(k);
    this.#dirty = true;
    this.update(true);
  }

  setPalette(palette: Palette): void {
    this.#palette = palette;
    this.#dirty = true;
    this.update(true);
  }

  setFilter(visible: ((r: ResourceRecord) => boolean) | null): void {
    this.#visible = visible;
    this.refresh();
  }

  select(id: string | null): void {
    this.#selected = id;
    this.refresh();
  }

  highlight(ids: string[] | null): void {
    this.#highlight = ids ? new Set(ids) : null;
    this.refresh();
  }

  refresh(): void {
    this.renderer.refresh({ skipIndexation: true });
  }

  /** The container was shown or resized. */
  resize(): void {
    this.renderer.resize();
    this.renderer.refresh();
  }

  fit(animate = true): void {
    // A little wider than the graph and to the right, so the labels of the last column fit.
    const state = { x: 0.56, y: 0.5, ratio: FIT_RATIO, angle: 0 };
    if (animate) void this.renderer.getCamera().animate(state, { duration: 300 });
    else this.renderer.getCamera().setState(state);
  }

  kill(): void {
    this.renderer.kill();
  }

  /**
   * Labels only where they can be read: when the rows are at least 14 px apart. Sizes are in screen pixels and grow
   * with the square root of the zoom, so a threshold above the node size shows the labels once zoomed in far enough.
   */
  #labelRule(layout: LayeredLayout, width: number, height: number): void {
    if (!width || !height) return;
    const pad = 80;
    const scale = Math.min((width - pad) / Math.max(layout.width, 1), (height - pad) / Math.max(layout.height, 1)) / FIT_RATIO;
    const spacing = ROW_GAP * Math.max(scale, 0.0001);
    const threshold = spacing >= 14 ? 0 : NODE_SIZE / Math.sqrt(spacing / 14);
    this.renderer.setSetting("labelRenderedSizeThreshold", threshold);
  }

  #draw(layout: LayeredLayout): void {
    const g = this.graph;
    const p = this.#palette;
    const keepNodes = new Set<string>();
    for (const n of layout.nodes) {
      keepNodes.add(n.id);
      const count = n.count ?? 0;
      const attrs: NodeAttrs = {
        x: n.x,
        y: -n.y,
        size: count ? Math.min(22, 8 + 2.5 * Math.log2(count + 1)) : n.state === "failed" ? NODE_SIZE + 1 : NODE_SIZE,
        color: p.states[n.state],
        label: n.label,
        kind: n.kind,
        count,
      };
      if (g.hasNode(n.id)) g.replaceNodeAttributes(n.id, attrs);
      else g.addNode(n.id, attrs);
    }
    g.forEachNode((id) => {
      if (!keepNodes.has(id)) g.dropNode(id);
    });
    // Drop the edges that are gone first: with kinds collapsed, two edges of the layout can join the same two nodes
    // (a link kind and a dependency between the same kinds), and the graph holds one edge per direction; the first wins.
    const keepEdges = new Set(layout.edges.map((e) => e.id));
    g.forEachEdge((id) => {
      if (!keepEdges.has(id)) g.dropEdge(id);
    });
    for (const e of layout.edges) {
      if (!g.hasNode(e.from) || !g.hasNode(e.to)) continue;
      if (!g.hasEdge(e.id) && g.hasDirectedEdge(e.from, e.to)) continue;
      const merged = e.count ?? 1;
      const attrs: EdgeAttrs = {
        kind: e.kind,
        resource: e.resource ?? null,
        color: e.kind === "link" ? (e.state ? translucent(p.states[e.state], 0.6) : p.edge) : e.kind === "depends" ? p.depends : p.edge,
        size: Math.min(6, (e.kind === "link" ? 1.3 : 0.8) + (merged > 1 ? Math.log2(merged) * 0.6 : 0)),
      };
      if (g.hasEdge(e.id)) g.replaceEdgeAttributes(e.id, attrs);
      else g.addDirectedEdgeWithKey(e.id, e.from, e.to, attrs);
    }
  }

  #hidden(id: string | null): boolean {
    if (!id || !this.#visible || id === this.#selected) return false;
    const r = this.#store.resources.get(id);
    return !!r && !this.#visible(r);
  }

  #nodeReducer(key: string, data: NodeDisplayData): Partial<NodeDisplayData> {
    const out: Partial<NodeDisplayData> = { labelColor: this.#palette.label };
    if (this.#hidden(key)) return { ...out, visibility: "hidden" };
    if (key === this.#selected) return { ...out, highlighted: true, size: Math.max(data.size * 1.6, 9), zIndex: 3 };
    if (this.#highlight) {
      if (this.#highlight.has(key)) return { ...out, size: Math.max(data.size * 1.4, 8), zIndex: 2, labelVisibility: "visible" };
      return { ...out, color: this.#palette.faded, zIndex: 0 };
    }
    return out;
  }

  #edgeReducer(key: string, data: EdgeDisplayData, attrs: EdgeAttrs): Partial<EdgeDisplayData> {
    const g = this.graph;
    const source = g.source(key);
    const target = g.target(key);
    if (this.#hidden(source) || this.#hidden(target) || this.#hidden(attrs.resource)) return { visibility: "hidden" };
    const selected = this.#selected;
    if (selected && (attrs.resource === selected || source === selected || target === selected))
      return { size: Math.max(data.size * 2, 2.5), color: attrs.resource === selected ? this.#palette.selected : data.color, zIndex: 2 };
    if (this.#highlight) {
      const h = this.#highlight;
      const on = attrs.resource ? h.has(attrs.resource) : h.has(source) && h.has(target);
      return on ? { size: 3, color: this.#palette.selected, zIndex: 2 } : { color: this.#palette.faded, zIndex: 0 };
    }
    return {};
  }
}

/** `#rrggbb` with an alpha, so hundreds of link edges stay readable; other colours pass through. */
function translucent(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color.trim());
  if (!hex) return color;
  return `rgba(${parseInt(hex[1], 16)}, ${parseInt(hex[2], 16)}, ${parseInt(hex[3], 16)}, ${alpha})`;
}
