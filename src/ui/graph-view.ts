// The drawing: sigma.js (WebGL) on a graphology graph. Thousands of nodes stay smooth because sigma draws them on the
// GPU and only the changes of each frame touch the graph. Positions come from the store's incremental layout and never
// change, so nothing jumps; the view only zooms out (when "Follow" is on) as the graph grows.
import Graph from "graphology";
import Sigma from "sigma";
import type { NodeDisplayData, EdgeDisplayData } from "sigma/types";
import type { ResourceState } from "../core/events.ts";
import type { Changes, GraphStore, ResourceRecord } from "../core/store.ts";

export interface Palette {
  states: Record<ResourceState, string>;
  edge: string;
  depends: string;
  faded: string;
  label: string;
  selected: string;
}

interface NodeAttrs {
  x: number;
  y: number;
  size: number;
  color: string;
  label: string;
}

interface EdgeAttrs {
  color: string;
  size: number;
  depends: boolean;
}

export interface GraphViewOptions {
  onSelect(id: string | null): void;
}

export class GraphView {
  readonly graph = new Graph<NodeAttrs, EdgeAttrs>({ type: "directed", multi: false, allowSelfLoops: false });
  readonly renderer: Sigma<NodeAttrs, EdgeAttrs>;
  #store: GraphStore;
  #palette: Palette;
  #visible: (r: ResourceRecord) => boolean = () => true;
  #filtering = false;
  #selected: string | null = null;
  #highlight: Set<string> | null = null;
  #neighbours = new Set<string>();
  #extent = 0;
  #box = emptyBox();
  #bbox = 0;
  follow = true;
  #lastFit = 0;
  /** Node sizes shrink as the graph grows, so thousands of nodes do not cover each other. */
  #scale = 1;

  constructor(container: HTMLElement, store: GraphStore, palette: Palette, options: GraphViewOptions) {
    this.#store = store;
    this.#palette = palette;
    this.renderer = new Sigma(this.graph, container, {
      settings: {
        // Sizes in screen pixels (sigma 4 defaults to graph units, which makes thousands of nodes specks).
        itemSizesReference: "screen",
        hideEdgesOnMove: true,
        renderEdgeLabels: false,
        labelRenderedSizeThreshold: 11,
        labelDensity: 0.25,
        minCameraRatio: 0.002,
        maxCameraRatio: 4,
        stagePadding: 24,
        allowInvalidContainer: true,
      },
      nodeReducer: (key, data) => this.#nodeReducer(key, data),
      edgeReducer: (key, data, attrs) => this.#edgeReducer(key, data, attrs),
    });
    this.#setBBox(2000);
    this.renderer.on("clickNode", ({ node }) => options.onSelect(node));
    this.renderer.on("clickStage", () => options.onSelect(null));
    // Zooming or dragging by hand ends following, so the view stays where the person put it.
    const stop = () => {
      this.follow = false;
      container.dispatchEvent(new CustomEvent("follow-change", { detail: { follow: false } }));
    };
    container.addEventListener("wheel", stop, { passive: true });
    container.addEventListener("pointerdown", (event) => {
      if (event.button === 0) container.addEventListener("pointermove", stop, { once: true });
    });
    container.addEventListener("pointerup", () => container.removeEventListener("pointermove", stop));
    new ResizeObserver(() => {
      if (this.follow) this.fit(false);
    }).observe(container);
  }

  /** Applies what the store changed since the last frame. */
  sync(changes: Changes): void {
    const g = this.graph;
    let grew = false;
    for (const id of changes.addedNodes) {
      const r = this.#store.resources.get(id);
      if (!r || g.hasNode(id)) continue;
      g.addNode(id, { x: r.x, y: -r.y, size: sizeFor(r, this.#scale), color: this.#palette.states[r.state], label: r.label ?? r.id });
      const b = this.#box;
      if (r.x < b.minX || r.x > b.maxX || -r.y < b.minY || -r.y > b.maxY) {
        b.minX = Math.min(b.minX, r.x);
        b.maxX = Math.max(b.maxX, r.x);
        b.minY = Math.min(b.minY, -r.y);
        b.maxY = Math.max(b.maxY, -r.y);
        grew = true;
      }
      const reach = Math.max(Math.abs(r.x), Math.abs(r.y));
      if (reach > this.#extent) {
        this.#extent = reach;
        grew = true;
      }
    }
    for (const id of changes.changedNodes) {
      const r = this.#store.resources.get(id);
      if (!r || !g.hasNode(id)) continue;
      g.mergeNodeAttributes(id, { color: this.#palette.states[r.state], label: r.label ?? r.id, size: sizeFor(r, this.#scale) });
    }
    for (const e of changes.addedEdges) {
      if (g.hasEdge(e.id) || !g.hasNode(e.from) || !g.hasNode(e.to)) continue;
      const depends = e.kind === "depends";
      g.addDirectedEdgeWithKey(e.id, e.from, e.to, {
        color: depends ? this.#palette.depends : this.#palette.edge,
        size: depends ? 0.8 : 1,
        depends,
      });
    }
    const scale = scaleFor(g.order);
    if (scale !== this.#scale) {
      this.#scale = scale;
      g.updateEachNodeAttributes((id, attrs) => {
        const r = this.#store.resources.get(id);
        return r ? { ...attrs, size: sizeFor(r, scale) } : attrs;
      });
    }
    if (grew && this.#extent * 1.15 > this.#bbox) this.#setBBox(nextSize(this.#extent * 1.3));
    if (this.follow && (grew || changes.addedNodes.length) && performance.now() - this.#lastFit > 400) this.fit(true);
  }

  /** Forgets everything drawn (the store was cleared). */
  reset(): void {
    this.graph.clear();
    this.#extent = 0;
    this.#box = emptyBox();
    this.#scale = 1;
    this.#selected = null;
    this.#highlight = null;
    this.#neighbours.clear();
    this.#setBBox(2000);
    this.renderer.getCamera().setState({ x: 0.5, y: 0.5, ratio: 1, angle: 0 });
  }

  /** Rebuilds the whole drawing from the store (after a replay jumps back). */
  rebuild(): void {
    this.graph.clear();
    this.#extent = 0;
    this.#box = emptyBox();
    const changes: Changes = {
      addedNodes: [...this.#store.resources.keys()],
      changedNodes: [],
      addedEdges: [...this.#store.edges.values()],
    };
    this.sync(changes);
    this.refresh();
  }

  setPalette(palette: Palette): void {
    this.#palette = palette;
    this.graph.updateEachNodeAttributes((id, attrs) => {
      const r = this.#store.resources.get(id);
      return r ? { ...attrs, color: palette.states[r.state] } : attrs;
    });
    this.graph.updateEachEdgeAttributes((_id, attrs) => ({ ...attrs, color: attrs.depends ? palette.depends : palette.edge }));
    this.refresh();
  }

  setFilter(visible: ((r: ResourceRecord) => boolean) | null): void {
    this.#filtering = visible !== null;
    this.#visible = visible ?? (() => true);
    this.refresh();
  }

  select(id: string | null): void {
    this.#selected = id;
    this.#neighbours = new Set(id && this.graph.hasNode(id) ? this.graph.neighbors(id) : []);
    this.refresh();
  }

  /** Dims everything except `ids` (a chain); null shows all again. */
  highlight(ids: string[] | null): void {
    this.#highlight = ids ? new Set(ids) : null;
    this.refresh();
  }

  get highlighted(): boolean {
    return this.#highlight !== null;
  }

  refresh(): void {
    this.renderer.refresh({ skipIndexation: true });
  }

  /** Shows the whole graph. */
  fit(animate = false): void {
    this.#lastFit = performance.now();
    const camera = this.renderer.getCamera();
    const b = this.#box;
    if (b.minX > b.maxX) return;
    // How much graph the screen shows at the current zoom; the zoom needed scales with it.
    const { width, height } = this.renderer.getDimensions();
    const current = camera.getState();
    // Pass the camera explicitly: sigma's own matrix is only updated at the next render.
    const a = this.renderer.viewportToGraph({ x: 0, y: 0 }, { cameraState: current });
    const c = this.renderer.viewportToGraph({ x: width, y: height }, { cameraState: current });
    const shownX = Math.abs(c.x - a.x) || 1;
    const shownY = Math.abs(c.y - a.y) || 1;
    const spanX = Math.max(b.maxX - b.minX, 300);
    const spanY = Math.max(b.maxY - b.minY, 300);
    const ratio = Math.min(4, current.ratio * Math.max(spanX / shownX, spanY / shownY) * 1.12);
    const centre = this.renderer.graphToFramedGraph({ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 });
    const state = { ...centre, ratio, angle: 0 };
    if (animate) void camera.animate(state, { duration: 350 });
    else camera.setState(state);
  }

  /** Moves the camera to one node and zooms in on it. */
  focus(id: string): void {
    const r = this.#store.resources.get(id);
    if (!r) return;
    this.follow = false;
    const framed = this.renderer.graphToFramedGraph({ x: r.x, y: -r.y });
    void this.renderer.getCamera().animate({ ...framed, ratio: Math.min(0.08, (400 / this.#bbox) * 2) }, { duration: 500 });
  }

  kill(): void {
    this.renderer.kill();
  }

  #setBBox(half: number): void {
    // A fixed frame around the origin: sigma maps it to the screen, so new nodes never rescale the others.
    // When the graph outgrows it, the frame doubles and the camera is corrected so the picture stays put.
    const camera = this.renderer.getCamera();
    const old = this.#bbox;
    const before = old ? camera.getState() : null;
    const centre = before ? this.renderer.framedGraphToGraph({ x: before.x, y: before.y }) : null;
    this.#bbox = half;
    this.renderer.setCustomBBox({ x: [-half, half], y: [-half, half] });
    this.renderer.refresh();
    if (before && centre && old) {
      const framed = this.renderer.graphToFramedGraph(centre);
      camera.setState({ ...framed, ratio: before.ratio * (old / half), angle: before.angle });
    }
  }

  #nodeReducer(key: string, data: NodeDisplayData): Partial<NodeDisplayData> {
    const out: Partial<NodeDisplayData> = { labelColor: this.#palette.label };
    if (this.#filtering) {
      const r = this.#store.resources.get(key);
      if (r && !this.#visible(r) && key !== this.#selected) return { ...out, visibility: "hidden" };
    }
    if (key === this.#selected) {
      return { ...out, highlighted: true, size: Math.max(data.size * 1.8, 9), zIndex: 3, labelVisibility: "visible" };
    }
    if (this.#highlight) {
      if (this.#highlight.has(key)) return { ...out, size: Math.max(data.size * 1.4, 6), zIndex: 2, labelVisibility: "visible" };
      return { ...out, color: this.#palette.faded, label: null, zIndex: 0 };
    }
    if (this.#selected && !this.#neighbours.has(key)) return { ...out, zIndex: 0 };
    if (this.#selected) return { ...out, zIndex: 1, labelVisibility: "visible" };
    return out;
  }

  #edgeReducer(key: string, data: EdgeDisplayData, attrs: EdgeAttrs): Partial<EdgeDisplayData> {
    const g = this.graph;
    const source = g.source(key);
    const target = g.target(key);
    if (this.#filtering) {
      const a = this.#store.resources.get(source);
      const b = this.#store.resources.get(target);
      if ((a && !this.#visible(a) && source !== this.#selected) || (b && !this.#visible(b) && target !== this.#selected))
        return { visibility: "hidden" };
    }
    if (this.#highlight) {
      const on = this.#highlight.has(source) && this.#highlight.has(target) && !attrs.depends;
      return on ? { size: 3, color: this.#palette.selected, zIndex: 2 } : { color: this.#palette.faded, zIndex: 0 };
    }
    if (this.#selected && (source === this.#selected || target === this.#selected))
      return { size: Math.max(data.size, 2), color: attrs.depends ? this.#palette.depends : this.#palette.selected, zIndex: 2 };
    return {};
  }
}

function sizeFor(r: ResourceRecord, scale: number): number {
  const base = r.depth === 0 ? 10 : r.depth === 1 ? 6.5 : r.depth === 2 ? 5 : 4;
  return (r.state === "failed" ? base + 1.5 : base) * (r.depth === 0 ? 1 : scale);
}

function scaleFor(nodes: number): number {
  return nodes < 300 ? 1 : nodes < 1500 ? 0.8 : nodes < 5000 ? 0.62 : 0.5;
}

function emptyBox() {
  return { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
}

function nextSize(value: number): number {
  return 2 ** Math.ceil(Math.log2(Math.max(value, 2000)));
}
