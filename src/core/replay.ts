// Replay of a recorded log on its own clock: play at a speed, pause, and scrub back and forth.
// Pure TypeScript, no DOM. Going back means rebuilding from the start (`reset: true`); the store is fast enough for
// that, and the layout is deterministic, so the picture comes back exactly as it was.
import type { GraphEvent } from "./events.ts";

export interface Step {
  /** Throw the current graph away and apply `events` from scratch. */
  reset: boolean;
  events: GraphEvent[];
}

export const SPEEDS = [0.25, 0.5, 1, 2, 5, 10, 25, 50, 100] as const;

export class Replay {
  readonly events: readonly GraphEvent[];
  readonly start: number;
  readonly end: number;
  #cursor = 0;
  #time: number;

  /** `events` must be sorted by time (parseNdjson does that). */
  constructor(events: readonly GraphEvent[]) {
    this.events = events;
    this.start = events.length ? events[0].ts : 0;
    this.end = events.length ? events[events.length - 1].ts : 0;
    this.#time = this.start - 1;
  }

  get duration(): number {
    return this.end - this.start;
  }

  /** Playback time; before the first event until something was played. */
  get time(): number {
    return this.#time;
  }

  /** How many events are applied. */
  get applied(): number {
    return this.#cursor;
  }

  get finished(): boolean {
    return this.#cursor >= this.events.length;
  }

  /** Moves playback to `time` (clamped to the log) and says what to apply. */
  seek(time: number): Step {
    const target = Math.min(Math.max(time, this.start - 1), this.end);
    if (target < this.#time) {
      this.#cursor = 0;
      this.#time = target;
      return { reset: true, events: this.#takeUntil(target) };
    }
    this.#time = target;
    return { reset: false, events: this.#takeUntil(target) };
  }

  /** Moves playback forward by `ms` of wall time at `speed`. */
  advance(ms: number, speed: number): Step {
    const from = this.#time < this.start ? this.start : this.#time;
    return this.seek(from + ms * speed);
  }

  /** Back to before the first event. */
  rewind(): Step {
    return this.seek(this.start - 1);
  }

  #takeUntil(time: number): GraphEvent[] {
    const out: GraphEvent[] = [];
    while (this.#cursor < this.events.length && this.events[this.#cursor].ts <= time) out.push(this.events[this.#cursor++]);
    return out;
  }
}
