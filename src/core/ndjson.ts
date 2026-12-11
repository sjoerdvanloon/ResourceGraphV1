// Reading and writing logs: NDJSON (one event per line), and the messages of a live stream.
import { EVENT_FORMAT_VERSION, parseEvent, type GraphEvent } from "./events.ts";

export interface LineError {
  line: number;
  error: string;
}

export interface ParsedLog {
  events: GraphEvent[];
  errors: LineError[];
}

const MAX_ERRORS = 50;

/**
 * Parses an NDJSON log. Blank lines and lines starting with `#` or `//` are skipped; a bad line is reported and skipped,
 * so one typo does not lose the rest of the log. The events are sorted by time (stable, so equal times keep their order).
 * A whole JSON array (`[{...}, {...}]`) is accepted too.
 */
export function parseNdjson(text: string, now: () => number = Date.now): ParsedLog {
  const events: GraphEvent[] = [];
  const errors: LineError[] = [];
  const trimmed = text.trim();
  const add = (value: unknown, line: number) => {
    const result = parseEvent(value, now);
    if (result.ok) events.push(result.event);
    else if (errors.length < MAX_ERRORS) errors.push({ line, error: result.error });
  };
  if (trimmed.startsWith("[")) {
    try {
      const array = JSON.parse(trimmed) as unknown;
      if (Array.isArray(array)) {
        array.forEach((value, index) => add(value, index + 1));
        return { events: sortByTime(events), errors };
      }
    } catch {
      // Not one JSON array after all: read it line by line below.
    }
  }
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      if (errors.length < MAX_ERRORS) errors.push({ line: index + 1, error: "not valid JSON" });
      return;
    }
    add(value, index + 1);
  });
  return { events: sortByTime(events), errors };
}

export function sortByTime(events: GraphEvent[]): GraphEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => a.event.ts - b.event.ts || a.index - b.index)
    .map((x) => x.event);
}

/** One event per line, with `v: 2` first so a reader knows the format. */
export function toNdjson(events: readonly GraphEvent[]): string {
  return events.map((event) => JSON.stringify({ v: EVENT_FORMAT_VERSION, ...event })).join("\n") + (events.length ? "\n" : "");
}

/**
 * A message from a live stream (SSE `data` or a WebSocket text frame): one event, a JSON array of events,
 * or several NDJSON lines. Events are kept in the order they came (a live stream is not re-sorted).
 */
export function parseLiveMessage(data: string, now: () => number = Date.now): ParsedLog {
  const trimmed = data.trim();
  if (!trimmed) return { events: [], errors: [] };
  if (trimmed.startsWith("[")) {
    try {
      const array = JSON.parse(trimmed) as unknown;
      if (Array.isArray(array)) {
        const events: GraphEvent[] = [];
        const errors: LineError[] = [];
        array.forEach((value, index) => {
          const result = parseEvent(value, now);
          if (result.ok) events.push(result.event);
          else errors.push({ line: index + 1, error: result.error });
        });
        return { events, errors };
      }
    } catch {
      return { events: [], errors: [{ line: 1, error: "not valid JSON" }] };
    }
  }
  const events: GraphEvent[] = [];
  const errors: LineError[] = [];
  trimmed.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    try {
      const result = parseEvent(JSON.parse(line), now);
      if (result.ok) events.push(result.event);
      else errors.push({ line: index + 1, error: result.error });
    } catch {
      errors.push({ line: index + 1, error: "not valid JSON" });
    }
  });
  return { events, errors };
}
