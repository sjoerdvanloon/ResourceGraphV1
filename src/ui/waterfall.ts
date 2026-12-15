// The waterfall: one row per call, grouped by kind, on a shared time axis. Each row shows waiting for dependencies (a
// thin line), waiting for a free slot (a light bar) and running (a solid bar in the state's colour, with a tick per
// retry). Calls on the critical path are outlined. Drawn on a canvas that only paints the rows in view, so thousands of
// calls scroll smoothly.
import type { GraphStore } from "../core/store.ts";
import type { Task, Timeline } from "../core/timing.ts";
import { duration, el } from "./dom.ts";
import type { Palette } from "./graph-view.ts";

type Row = { type: "kind"; kind: string; count: number; deletes: number; meanMs: number } | { type: "task"; task: Task };

const AXIS = 24;
const ROW = 16;
const HEADER = 22;
const LABEL = 180;

export interface WaterfallOptions {
  onSelect(resourceId: string | null): void;
}

export class Waterfall {
  readonly element: HTMLElement;
  #canvas: HTMLCanvasElement;
  #sizer: HTMLElement;
  #tip: HTMLElement;
  #store: GraphStore;
  #palette: Palette;
  #timeline: Timeline | null = null;
  #critical = new Set<string>();
  #rows: Row[] = [];
  #offsets: number[] = [];
  #height = 0;
  #selected: string | null = null;
  #hover = -1;
  criticalOnly = false;

  constructor(container: HTMLElement, store: GraphStore, palette: Palette, options: WaterfallOptions) {
    this.element = container;
    this.#store = store;
    this.#palette = palette;
    this.#canvas = el("canvas", { class: "waterfall-canvas" });
    this.#sizer = el("div", { class: "waterfall-sizer" });
    this.#tip = el("div", { class: "waterfall-tip", attrs: { role: "tooltip" } });
    this.#tip.hidden = true;
    container.append(this.#canvas, this.#sizer);
    container.parentElement?.append(this.#tip);
    container.addEventListener("scroll", () => this.draw(), { passive: true });
    new ResizeObserver(() => this.#measure()).observe(container);
    this.#canvas.addEventListener("mousemove", (event) => this.#onHover(event));
    this.#canvas.addEventListener("mouseleave", () => {
      this.#hover = -1;
      this.#tip.hidden = true;
      this.draw();
    });
    this.#canvas.addEventListener("click", (event) => {
      const row = this.#rowAt(event.offsetY);
      const r = row >= 0 ? this.#rows[row] : undefined;
      options.onSelect(r?.type === "task" ? (r.task.resources[0] ?? null) : null);
    });
  }

  setData(timeline: Timeline | null, criticalTasks: Iterable<string>): void {
    this.#timeline = timeline;
    this.#critical = new Set(criticalTasks);
    this.#build();
  }

  setCriticalOnly(on: boolean): void {
    this.criticalOnly = on;
    this.#build();
  }

  setPalette(palette: Palette): void {
    this.#palette = palette;
    this.draw();
  }

  select(resourceId: string | null): void {
    this.#selected = resourceId;
    this.draw();
  }

  /** The container was shown or resized. */
  resize(): void {
    this.#measure();
  }

  #build(): void {
    const rows: Row[] = [];
    const tl = this.#timeline;
    if (tl) {
      const groups = new Map<string, Task[]>();
      for (const t of tl.tasks) {
        if (this.criticalOnly && !this.#critical.has(t.id)) continue;
        const list = groups.get(t.kind);
        if (list) list.push(t);
        else groups.set(t.kind, [t]);
      }
      // Kinds in the order their first call started; calls by start time.
      const kinds = [...groups.entries()].sort((a, b) => a[1][0].start - b[1][0].start);
      for (const [kind, list] of kinds) {
        const mean = list.reduce((s, t) => s + (t.end - t.start), 0) / list.length;
        const deletes = list.filter((t) => t.action === "delete").length;
        rows.push({ type: "kind", kind, count: list.length, deletes, meanMs: mean });
        for (const task of list) rows.push({ type: "task", task });
      }
    }
    this.#rows = rows;
    let y = AXIS;
    this.#offsets = rows.map((r) => {
      const at = y;
      y += r.type === "kind" ? HEADER : ROW;
      return at;
    });
    this.#height = y + 8;
    this.#measure();
  }

  #measure(): void {
    const view = this.element.clientHeight;
    this.#sizer.style.height = `${Math.max(0, this.#height - view)}px`;
    this.draw();
  }

  #rowAt(y: number): number {
    const top = this.element.scrollTop;
    const at = y + top;
    if (y < AXIS) return -1;
    // Binary search on the row offsets.
    let lo = 0;
    let hi = this.#offsets.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.#offsets[mid] <= at) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  }

  #x(t: number, width: number): number {
    const tl = this.#timeline;
    if (!tl) return LABEL;
    const span = Math.max(tl.end - tl.t0, 1);
    return LABEL + ((t - tl.t0) / span) * (width - LABEL - 14);
  }

  draw(): void {
    const canvas = this.#canvas;
    const width = this.element.clientWidth;
    const height = this.element.clientHeight;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const css = getComputedStyle(this.element);
    const muted = css.getPropertyValue("--sj-muted").trim() || "#999";
    const line = css.getPropertyValue("--sj-border").trim() || "#444";
    const p = this.#palette;
    const tl = this.#timeline;
    ctx.font = "12px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    if (!tl || !this.#rows.length) {
      ctx.fillStyle = muted;
      ctx.fillText(tl ? "No calls on the critical path yet." : "No calls yet: start a run.", 12, AXIS + 16);
      return;
    }
    const top = this.element.scrollTop;
    const first = Math.max(0, this.#rowAt(AXIS));
    for (let i = first; i < this.#rows.length; i++) {
      const y = this.#offsets[i] - top;
      if (y > height) break;
      const row = this.#rows[i];
      if (row.type === "kind") {
        ctx.fillStyle = p.label;
        ctx.font = "600 12px system-ui, sans-serif";
        ctx.fillText(`${row.kind} · ${callCount(row.count, row.deletes)} · mean ${duration(row.meanMs)}`, 8, y + HEADER / 2 + 2);
        ctx.font = "12px system-ui, sans-serif";
        ctx.fillStyle = line;
        ctx.fillRect(0, y + HEADER - 1, width, 1);
        continue;
      }
      const t = row.task;
      const mid = y + ROW / 2;
      const isSelected = this.#selected !== null && t.resources.includes(this.#selected);
      if (isSelected || i === this.#hover) {
        ctx.fillStyle = isSelected ? withAlpha(p.selected, 0.14) : withAlpha(p.selected, 0.07);
        ctx.fillRect(0, y, width, ROW);
      }
      const critical = this.#critical.has(t.id);
      const deleting = t.action === "delete";
      // A delete row gets a stripe in the delete colour before its label ("Delete …").
      if (deleting) {
        ctx.fillStyle = p.states.deleting;
        ctx.fillRect(2, mid - 5, 3, 10);
      }
      ctx.fillStyle = critical ? p.label : muted;
      ctx.font = critical ? "600 11px system-ui, sans-serif" : "11px system-ui, sans-serif";
      ctx.fillText(clip(ctx, t.label, LABEL - 14), 8, mid);
      const xq = this.#x(t.queued, width);
      const xr = this.#x(t.ready, width);
      const xs = this.#x(t.start, width);
      const xe = Math.max(this.#x(t.end, width), xs + 1.5);
      // Waiting for dependencies: a thin line.
      if (xr > xq) {
        ctx.fillStyle = muted;
        ctx.fillRect(xq, mid - 0.5, xr - xq, 1);
      }
      // Waiting for a slot: a light bar.
      if (xs > xr) {
        ctx.fillStyle = withAlpha(p.states.pending, 0.45);
        ctx.fillRect(xr, mid - 3, xs - xr, 6);
      }
      // Delete calls in the delete colour (see-through while running), so they never read as a create.
      if (deleting) ctx.fillStyle = t.status === "failed" ? p.states.failed : withAlpha(p.states.deleting, t.status === "running" ? 0.55 : 1);
      else ctx.fillStyle = p.states[t.status === "succeeded" ? "done" : t.status === "failed" ? "failed" : "in_progress"];
      ctx.fillRect(xs, mid - 5, xe - xs, 10);
      const attempts = this.#store.calls.get(t.id)?.attempts ?? [];
      if (attempts.length > 1) {
        ctx.fillStyle = p.states.failed;
        for (const a of attempts.slice(1)) ctx.fillRect(this.#x(a.start, width) - 0.75, mid - 7, 1.5, 14);
      }
      if (critical) {
        ctx.strokeStyle = p.selected;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(xs - 1, mid - 6, xe - xs + 2, 12);
      }
    }
    this.#axis(ctx, width, muted, line);
  }

  #axis(ctx: CanvasRenderingContext2D, width: number, muted: string, line: string): void {
    const tl = this.#timeline as Timeline;
    const css = getComputedStyle(this.element);
    ctx.fillStyle = css.getPropertyValue("--sj-surface").trim() || "#222";
    ctx.fillRect(0, 0, width, AXIS);
    ctx.fillStyle = line;
    ctx.fillRect(0, AXIS - 1, width, 1);
    const span = Math.max(tl.end - tl.t0, 1);
    const step = niceStep(span / Math.max(2, Math.floor((width - LABEL) / 90)));
    ctx.fillStyle = muted;
    ctx.font = "11px system-ui, sans-serif";
    ctx.fillText("time since the start", 8, AXIS / 2);
    for (let t = 0; t <= span + 1e-9; t += step) {
      const x = this.#x(tl.t0 + t, width);
      ctx.fillStyle = line;
      ctx.fillRect(x, AXIS - 6, 1, 6);
      ctx.fillStyle = muted;
      ctx.fillText(duration(t), x + 3, AXIS / 2);
    }
  }

  #onHover(event: MouseEvent): void {
    const index = this.#rowAt(event.offsetY);
    if (index !== this.#hover) {
      this.#hover = index;
      this.draw();
    }
    const row = index >= 0 ? this.#rows[index] : undefined;
    if (!row || row.type !== "task" || !this.#timeline) {
      this.#tip.hidden = true;
      return;
    }
    const t = row.task;
    const t0 = this.#timeline.t0;
    const lines = [
      `${t.kind} · ${t.label}${t.resources.length > 1 ? ` (batch of ${t.resources.length})` : ""}`,
      `asked +${duration(t.queued - t0)} · ready +${duration(t.ready - t0)} · started +${duration(t.start - t0)} · finished +${duration(t.end - t0)}`,
      `waited ${duration(t.ready - t.queued)} for dependencies, ${duration(t.start - t.ready)} for a slot; ran ${duration(t.end - t.start)}${t.attempts > 1 ? ` in ${t.attempts} attempts` : ""}`,
    ];
    if (this.#critical.has(t.id)) lines.push("On the critical path");
    this.#tip.replaceChildren(...lines.map((text) => el("div", { text })));
    this.#tip.hidden = false;
    const box = this.element.getBoundingClientRect();
    const parent = this.#tip.parentElement?.getBoundingClientRect() ?? box;
    const x = Math.min(event.clientX - parent.left + 12, parent.width - 340);
    const y = event.clientY - parent.top + 14;
    this.#tip.style.left = `${Math.max(4, x)}px`;
    this.#tip.style.top = `${Math.min(y, parent.height - 80)}px`;
  }
}

/** "3 calls", or "2 creates, 1 delete" when some of them delete. */
function callCount(count: number, deletes: number): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return deletes ? `${plural(count - deletes, "create")}, ${plural(deletes, "delete")}` : plural(count, "call");
}

function clip(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + "…").width <= max) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + "…";
}

function niceStep(raw: number): number {
  const power = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  for (const m of [1, 2, 5, 10]) if (m * power >= raw) return m * power;
  return 10 * power;
}

function withAlpha(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color.trim());
  if (!hex) return color;
  return `rgba(${parseInt(hex[1], 16)}, ${parseInt(hex[2], 16)}, ${parseInt(hex[3], 16)}, ${alpha})`;
}
