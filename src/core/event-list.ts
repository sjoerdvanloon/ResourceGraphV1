// The Events view's model: every event of the run as a row, in the order it was applied. Pure TypeScript, no DOM.
// It follows the store's log: a live stream appends to it, and Playback rebuilds it up to the current position from
// the same event objects, so the rows built once stay and only how many of them are in the log now (`visible`) moves.
import { EVENT_NAMES, type EventName, type GraphEvent } from "./events.ts";

export interface EventRow {
  /** Position in the run, from 0. */
  index: number;
  event: GraphEvent;
  type: EventName;
  call?: string;
  /** The resource shown; a batch call adds "+N" in the view. */
  resource?: string;
  /** Every resource the row is about, for selecting and highlighting: a call's result rows get the call's resources. */
  resources: readonly string[];
  step?: string;
  label?: string;
  action?: string;
  /** Parent, via, or where an edge points to. */
  link?: string;
  state?: string;
  error?: string;
}

/** What a row needs of a call started earlier. */
export interface CallInfo {
  resources: readonly string[];
  action: string;
}

/** The fields of one event as a row; `calls` gives the calls started earlier, for the rows that end them. */
export function describeEvent(event: GraphEvent, calls: ReadonlyMap<string, CallInfo>): Omit<EventRow, "index"> {
  const row: Omit<EventRow, "index"> = { event, type: event.event, resources: [] };
  switch (event.event) {
    case "call.started": {
      const ids = event.resources ?? (event.resource ? [event.resource] : []);
      return { ...row, call: event.call, resource: ids[0], resources: ids, step: event.step, label: event.label ?? event.operation, action: event.action ?? "create", link: joined(["parent", event.parent]) };
    }
    case "call.succeeded":
    case "call.failed":
    case "call.retried": {
      const call = calls.get(event.call);
      const ids = call?.resources ?? [];
      return {
        ...row,
        call: event.call,
        resource: ids[0],
        resources: ids,
        action: call?.action,
        state: event.event === "call.retried" && event.attempt ? `attempt ${event.attempt}` : undefined,
        error: event.event === "call.succeeded" ? undefined : event.error,
      };
    }
    case "resource.discovered":
      return { ...row, resource: event.id, resources: [event.id], label: event.label ? `${event.type} ${event.label}` : event.type, link: joined(["parent", event.parent], ["via", event.via]), state: event.state };
    case "resource.state":
      return { ...row, resource: event.id, resources: [event.id], state: event.state };
    case "resource.ready":
      return { ...row, resource: event.id, resources: [event.id] };
    case "edge.added":
      return { ...row, resource: event.from, resources: [event.from, event.to], link: `to ${event.to}${event.kind && event.kind !== "child" ? ` (${event.kind})` : ""}` };
    case "step.started":
      return { ...row, step: event.step, label: event.label ?? event.operation, link: joined(["parent", event.parent]) };
    case "step.ended":
      return { ...row, step: event.step, error: event.error };
    case "run.info":
      return { ...row, label: event.name, action: event.action, link: joined(["arrangement", event.arrangement], ["request", event.request]) };
    case "test.ended":
      return { ...row, label: event.test, state: event.result, link: event.got };
    case "arrange.item":
      return { ...row, resource: event.key, resources: [event.key], label: event.name, action: event.action, link: joined(["via", event.via], ["id", event.externalId]) };
  }
}

function joined(...parts: [string, string | undefined][]): string | undefined {
  const text = parts.filter(([, value]) => value).map(([name, value]) => `${name} ${value}`).join(" · ");
  return text || undefined;
}

/** How many of the ascending numbers in `sorted` are below `limit`. */
export function countBelow(sorted: readonly number[], limit: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < limit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class EventList {
  #rows: EventRow[] = [];
  #visible = 0;
  #calls = new Map<string, CallInfo>();
  /** Row indexes per event type, ascending. */
  #byType = new Map<EventName, number[]>();
  /** The chosen types; empty shows every type. */
  #types = new Set<EventName>();
  /** Row indexes of the chosen types, ascending; null while every type is shown. */
  #shown: number[] | null = null;
  #version = 0;

  get rows(): readonly EventRow[] {
    return this.#rows;
  }

  /** How many rows are in the log now: up to the Playback position, or everything a stream sent so far. */
  get visible(): number {
    return this.#visible;
  }

  /** Changes whenever what the view shows changes. */
  get version(): number {
    return this.#version;
  }

  get types(): ReadonlySet<EventName> {
    return this.#types;
  }

  /**
   * Follows the store's log. Rows already built for the same event objects are kept: going back in Playback only
   * lowers `visible`, and playing on raises it again. Says whether anything changed.
   */
  sync(log: readonly GraphEvent[]): boolean {
    const n = log.length;
    const rows = this.#rows;
    const built = rows.length;
    const same = (i: number) => rows[i].event === log[i];
    let rebuilt = false;
    if (n > 0 && !(built >= n && same(0) && same(n - 1))) {
      if (built < n && (built === 0 || (same(0) && same(built - 1)))) for (let i = built; i < n; i++) this.#add(log[i]);
      else {
        this.#reset();
        for (const event of log) this.#add(event);
        rebuilt = true;
      }
    }
    if (!rebuilt && n === this.#visible) return false;
    this.#visible = n;
    this.#version++;
    return true;
  }

  /** Shows only these types; none shows every type. */
  setTypes(types: Iterable<EventName>): void {
    this.#types = new Set(types);
    this.#rebuildShown();
    this.#version++;
  }

  /** How many rows show: of the chosen types, up to `visible`. */
  get shownCount(): number {
    return this.#shown ? countBelow(this.#shown, this.#visible) : this.#visible;
  }

  /** The row at a place in the shown list. */
  shownAt(position: number): EventRow {
    return this.#rows[this.#shown ? this.#shown[position] : position];
  }

  /** Where a row is in the shown list, or -1 when it is filtered out or not reached yet. */
  positionOf(index: number): number {
    if (index < 0 || index >= this.#visible) return -1;
    if (!this.#shown) return index;
    const at = countBelow(this.#shown, index);
    return this.#shown[at] === index ? at : -1;
  }

  /** The types in the run so far with how many events each has, in the format's order. */
  counts(): { type: EventName; count: number }[] {
    const out: { type: EventName; count: number }[] = [];
    for (const type of EVENT_NAMES) {
      const list = this.#byType.get(type);
      const count = list ? countBelow(list, this.#visible) : 0;
      if (count) out.push({ type, count });
    }
    return out;
  }

  #reset(): void {
    this.#rows = [];
    this.#calls = new Map();
    this.#byType = new Map();
    this.#shown = this.#types.size ? [] : null;
  }

  #add(event: GraphEvent): void {
    const index = this.#rows.length;
    const row: EventRow = { index, ...describeEvent(event, this.#calls) };
    if (event.event === "call.started") this.#calls.set(event.call, { resources: row.resources, action: row.action ?? "create" });
    this.#rows.push(row);
    const list = this.#byType.get(row.type);
    if (list) list.push(index);
    else this.#byType.set(row.type, [index]);
    if (this.#shown && this.#types.has(row.type)) this.#shown.push(index);
  }

  #rebuildShown(): void {
    if (!this.#types.size) {
      this.#shown = null;
      return;
    }
    const shown: number[] = [];
    for (const type of this.#types) shown.push(...(this.#byType.get(type) ?? []));
    this.#shown = shown.sort((a, b) => a - b);
  }
}
