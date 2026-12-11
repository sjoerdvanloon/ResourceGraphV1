// The event format, version 1. Every way in (the page API, an NDJSON log, a live stream, the simulator) speaks it.
// Pure TypeScript: no DOM. The README documents the same format for people writing their own producers.

export const EVENT_FORMAT_VERSION = 1;

export const RESOURCE_STATES = ["pending", "in_progress", "done", "failed"] as const;
export type ResourceState = (typeof RESOURCE_STATES)[number];

export const EDGE_KINDS = ["child", "depends"] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

interface Base {
  /** Format version; optional, 1 when left out. */
  v?: 1;
  /** Milliseconds: a Unix epoch time or any clock that only moves forward. ISO strings are turned into this. */
  ts: number;
}

/** A call (an HTTP request, a query, a job) started. `resource` is what it resolves; `parent` is the resource whose work started it. */
export interface CallStarted extends Base {
  event: "call.started";
  call: string;
  resource?: string;
  parent?: string;
  label?: string;
}
export interface CallSucceeded extends Base {
  event: "call.succeeded";
  call: string;
}
/** The call gave up. A failure that will be retried is a `call.retried` instead. */
export interface CallFailed extends Base {
  event: "call.failed";
  call: string;
  error?: string;
}
/** The call failed and starts again; `attempt` is the new attempt number (2 for the first retry). */
export interface CallRetried extends Base {
  event: "call.retried";
  call: string;
  attempt?: number;
  error?: string;
}
/** A resource became known. `parent` makes it a child in the discovery tree; `via` names the call that found it. */
export interface ResourceDiscovered extends Base {
  event: "resource.discovered";
  id: string;
  type: string;
  label?: string;
  parent?: string;
  via?: string;
}
/** An edge between two resources. `child` is part of the discovery tree, `depends` is an extra dependency (drawn in its own colour). */
export interface EdgeAdded extends Base {
  event: "edge.added";
  from: string;
  to: string;
  kind?: EdgeKind;
}
/** Sets a resource's state directly, for producers that track state themselves. */
export interface StateChanged extends Base {
  event: "resource.state";
  id: string;
  state: ResourceState;
}

export type GraphEvent =
  | CallStarted
  | CallSucceeded
  | CallFailed
  | CallRetried
  | ResourceDiscovered
  | EdgeAdded
  | StateChanged;

export type EventName = GraphEvent["event"];
export const EVENT_NAMES: readonly EventName[] = [
  "call.started",
  "call.succeeded",
  "call.failed",
  "call.retried",
  "resource.discovered",
  "edge.added",
  "resource.state",
];

export type ParseResult = { ok: true; event: GraphEvent } | { ok: false; error: string };

const MAX_TEXT = 500;

function text(o: Record<string, unknown>, key: string, required: boolean): string | undefined | Error {
  const value = o[key];
  if (value === undefined || value === null) return required ? new Error(`"${key}" is missing`) : undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string" || value.length === 0) return new Error(`"${key}" must be a non-empty string`);
  return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value;
}

function timestamp(value: unknown, now: () => number): number | Error {
  if (value === undefined || value === null) return now();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return ms;
  }
  return new Error(`"ts" must be milliseconds or an ISO date`);
}

/**
 * Checks and normalises one event from untrusted input. Unknown fields are dropped; a missing `ts` becomes `now()`.
 * Numbers used as ids become strings, so `{"id": 7}` and `{"id": "7"}` are the same resource.
 */
export function parseEvent(input: unknown, now: () => number = Date.now): ParseResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "an event must be an object" };
  const o = input as Record<string, unknown>;
  if (o.v !== undefined && o.v !== EVENT_FORMAT_VERSION) return { ok: false, error: `unsupported format version ${String(o.v)}` };
  const name = o.event;
  if (typeof name !== "string" || !(EVENT_NAMES as readonly string[]).includes(name))
    return { ok: false, error: `"event" must be one of ${EVENT_NAMES.join(", ")}` };
  const ts = timestamp(o.ts, now);
  if (ts instanceof Error) return { ok: false, error: ts.message };

  const fields: Record<string, string | undefined> = {};
  const need = (key: string, required = true): boolean => {
    const value = text(o, key, required);
    if (value instanceof Error) throw value;
    fields[key] = value;
    return true;
  };
  try {
    switch (name) {
      case "call.started":
        need("call");
        need("resource", false);
        need("parent", false);
        need("label", false);
        break;
      case "call.succeeded":
        need("call");
        break;
      case "call.failed":
        need("call");
        need("error", false);
        break;
      case "call.retried":
        need("call");
        need("error", false);
        break;
      case "resource.discovered":
        need("id");
        need("type");
        need("label", false);
        need("parent", false);
        need("via", false);
        break;
      case "edge.added":
        need("from");
        need("to");
        break;
      case "resource.state":
        need("id");
        break;
    }
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }

  const event: Record<string, unknown> = { event: name, ts };
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) event[key] = value;

  if (name === "call.retried" && o.attempt !== undefined) {
    if (typeof o.attempt !== "number" || !Number.isInteger(o.attempt) || o.attempt < 2)
      return { ok: false, error: `"attempt" must be a whole number of at least 2` };
    event.attempt = o.attempt;
  }
  if (name === "edge.added") {
    const kind = o.kind ?? "child";
    if (!(EDGE_KINDS as readonly unknown[]).includes(kind)) return { ok: false, error: `"kind" must be child or depends` };
    event.kind = kind;
    if (fields.from === fields.to) return { ok: false, error: "an edge cannot point to itself" };
  }
  if (name === "resource.state") {
    if (!(RESOURCE_STATES as readonly unknown[]).includes(o.state))
      return { ok: false, error: `"state" must be one of ${RESOURCE_STATES.join(", ")}` };
    event.state = o.state;
  }
  if (name === "resource.discovered" && fields.parent === fields.id) return { ok: false, error: "a resource cannot be its own parent" };
  return { ok: true, event: event as unknown as GraphEvent };
}
