// The event format, version 2. Every way in (the page API, an NDJSON log, a live stream, the simulator, the recorder)
// speaks it. Version 2 adds timing: `resource.ready` (its dependencies are done), batch calls (`resources` on
// `call.started`), `run.info`, and steps: `step.started` / `step.ended` and `operation`, `collection` and `step` on a
// call, so calls can be grouped by the step of the script that made them. Version 1 lines are still read: they are
// version 2 without the new parts.
// Pure TypeScript: no DOM. The README documents the same format for people writing their own producers.

export const EVENT_FORMAT_VERSION = 2;
export const EVENT_FORMAT_VERSIONS: readonly number[] = [1, 2];
export const RUN_SOURCES = ["simulated", "replayed", "live", "recorded"] as const;
export type RunSource = (typeof RUN_SOURCES)[number];
export const TEST_RESULTS = ["passed", "failed", "skipped"] as const;
export type TestResult = (typeof TEST_RESULTS)[number];

export const RESOURCE_STATES = ["pending", "in_progress", "done", "failed", "deleting", "deleted"] as const;
/** What a call does to its resources: creates them (the default) or deletes them (a destroy run). */
export const CALL_ACTIONS = ["create", "delete"] as const;
export type CallAction = (typeof CALL_ACTIONS)[number];
/** What a run does: arranges data, or destroys it. */
export const RUN_ACTIONS = ["arrange", "destroy"] as const;
export type RunAction = (typeof RUN_ACTIONS)[number];
export type ResourceState = (typeof RESOURCE_STATES)[number];

export const EDGE_KINDS = ["child", "depends"] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

interface Base {
  /** Format version, 1 or 2; optional. */
  v?: 1 | 2;
  /** Milliseconds: a Unix epoch time or any clock that only moves forward. ISO strings are turned into this. */
  ts: number;
}

/**
 * A call (an HTTP request, a query, a job) started. `resource` is what it resolves; `parent` is the resource whose work
 * started it. Version 2: `resources` lists every resource a batch call creates (`resource` is then the first);
 * `operation` names what the call does ("createUser"), `collection` the group it belongs to ("Users"), and `step` the
 * id of the run's step (`step.started`) that made it. `attrs` are the call's own attributes ({"caseType": "Complaint"}),
 * which the steps view can group by.
 */
export interface CallStarted extends Base {
  event: "call.started";
  call: string;
  resource?: string;
  resources?: string[];
  parent?: string;
  label?: string;
  operation?: string;
  collection?: string;
  step?: string;
  attrs?: Record<string, string>;
  /** "delete": the call deletes its resources (they go to deleting, then deleted). Left out: it creates them. */
  action?: CallAction;
}

/** At most this many attributes per call; longer keys and values are refused or cut. */
export const MAX_ATTRS = 20;
const MAX_ATTR_KEY = 60;
const MAX_ATTR_VALUE = 200;
/**
 * Version 2. A step of the run began: a named piece of the script ("Create users") that makes calls and may hold other
 * steps. `parent` is the step it runs in, so steps nest; `operation` and `collection` mean the same as on a call.
 */
export interface StepStarted extends Base {
  event: "step.started";
  step: string;
  operation?: string;
  collection?: string;
  parent?: string;
  label?: string;
}
/** Version 2. The step ended; `error` when it threw. */
export interface StepEnded extends Base {
  event: "step.ended";
  step: string;
  error?: string;
}
/**
 * Version 2. The resource's dependencies are done: from here it only waits for a free slot. With `resource.discovered`
 * (asked for) and `call.started` (got a slot) this splits waiting into waiting for dependencies and waiting for a slot.
 */
export interface ResourceReady extends Base {
  event: "resource.ready";
  id: string;
}
/** Version 2. Describes the run: its name, where it came from and the concurrency limit it ran with. */
export interface RunInfo extends Base {
  event: "run.info";
  name?: string;
  source?: RunSource;
  concurrency?: number;
  /** An arrange run: the arrangement's id, its suite, the blueprint's revision and the scope it ran for. */
  arrangement?: string;
  suite?: string;
  revision?: number;
  scope?: string;
  /** What the run does: arranges data (the default) or destroys it. */
  action?: RunAction;
  /** The request it ran for. */
  request?: string;
}
/** An arrange run: a test that used the arranged data ended. `got` says what it was given ("LR-001, reporter user-03"). */
export interface TestEnded extends Base {
  event: "test.ended";
  test: string;
  got?: string;
  result: TestResult;
}
/**
 * An arrange run: one item is settled. `key` is the item (`cases#0`, also its resource id), `node` its blueprint node,
 * `name` its final name and `externalId` the id the test API gave it. `action`: created, reused (found by name, or
 * skipped because it was there: `via`) or failed.
 */
export interface ArrangeItem extends Base {
  event: "arrange.item";
  key: string;
  node: string;
  kind: string;
  name: string;
  externalId?: string;
  action: ItemAction;
  via?: "lookup" | "skip";
}
export const ITEM_ACTIONS = ["created", "reused", "failed", "deleted"] as const;
export type ItemAction = (typeof ITEM_ACTIONS)[number];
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
  /** The state it starts in: "done" for a resource that already exists (what a destroy run will delete). */
  state?: ResourceState;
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
  | StateChanged
  | ResourceReady
  | RunInfo
  | StepStarted
  | StepEnded
  | TestEnded
  | ArrangeItem;

export type EventName = GraphEvent["event"];
export const EVENT_NAMES: readonly EventName[] = [
  "call.started",
  "call.succeeded",
  "call.failed",
  "call.retried",
  "resource.discovered",
  "edge.added",
  "resource.state",
  "resource.ready",
  "run.info",
  "step.started",
  "step.ended",
  "test.ended",
  "arrange.item",
];

const MAX_BATCH = 1000;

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
  if (o.v !== undefined && !EVENT_FORMAT_VERSIONS.includes(o.v as number))
    return { ok: false, error: `unsupported format version ${String(o.v)}` };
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
        need("operation", false);
        need("collection", false);
        need("step", false);
        break;
      case "step.started":
        need("step");
        need("operation", false);
        need("collection", false);
        need("parent", false);
        need("label", false);
        break;
      case "step.ended":
        need("step");
        need("error", false);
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
      case "resource.ready":
        need("id");
        break;
      case "arrange.item":
        need("key");
        need("node");
        need("kind");
        need("name");
        need("externalId", false);
        break;
      case "test.ended":
        need("test");
        need("got", false);
        break;
      case "run.info":
        need("arrangement", false);
        need("request", false);
        need("suite", false);
        need("scope", false);
        need("name", false);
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
  if (name === "resource.state" || (name === "resource.discovered" && o.state !== undefined)) {
    if (!(RESOURCE_STATES as readonly unknown[]).includes(o.state))
      return { ok: false, error: `"state" must be one of ${RESOURCE_STATES.join(", ")}` };
    event.state = o.state;
  }
  if (name === "call.started" && o.action !== undefined) {
    if (!(CALL_ACTIONS as readonly unknown[]).includes(o.action)) return { ok: false, error: `"action" must be one of ${CALL_ACTIONS.join(", ")}` };
    if (o.action !== "create") event.action = o.action;
  }
  if (name === "run.info" && o.action !== undefined) {
    if (!(RUN_ACTIONS as readonly unknown[]).includes(o.action)) return { ok: false, error: `"action" must be one of ${RUN_ACTIONS.join(", ")}` };
    event.action = o.action;
  }
  if (name === "resource.discovered" && fields.parent === fields.id) return { ok: false, error: "a resource cannot be its own parent" };
  if (name === "step.started" && fields.parent === fields.step) return { ok: false, error: "a step cannot be its own parent" };
  if (name === "call.started" && o.resources !== undefined) {
    if (!Array.isArray(o.resources) || o.resources.length === 0 || o.resources.length > MAX_BATCH)
      return { ok: false, error: `"resources" must be a list of 1 to ${MAX_BATCH} ids` };
    const ids: string[] = [];
    for (const value of o.resources) {
      const id = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
      if (typeof id !== "string" || id.length === 0 || id.length > MAX_TEXT)
        return { ok: false, error: `"resources" must hold non-empty strings` };
      if (!ids.includes(id)) ids.push(id);
    }
    event.resources = ids;
    if (fields.resource === undefined) event.resource = ids[0];
    else if (!ids.includes(fields.resource)) ids.unshift(fields.resource);
  }
  if (name === "call.started" && o.attrs !== undefined && o.attrs !== null) {
    if (typeof o.attrs !== "object" || Array.isArray(o.attrs)) return { ok: false, error: `"attrs" must be an object` };
    const entries = Object.entries(o.attrs as Record<string, unknown>);
    if (entries.length > MAX_ATTRS) return { ok: false, error: `"attrs" holds at most ${MAX_ATTRS} attributes` };
    const attrs: Record<string, string> = {};
    for (const [key, raw] of entries) {
      if (!key || key.length > MAX_ATTR_KEY) return { ok: false, error: `an attribute name must be 1 to ${MAX_ATTR_KEY} characters` };
      if (raw === null || raw === undefined || raw === "") continue;
      if (typeof raw === "boolean" || (typeof raw === "number" && Number.isFinite(raw))) attrs[key] = String(raw);
      else if (typeof raw === "string") attrs[key] = raw.slice(0, MAX_ATTR_VALUE);
      else return { ok: false, error: `attribute "${key.slice(0, MAX_ATTR_KEY)}" must be text, a number or true/false` };
    }
    if (Object.keys(attrs).length) event.attrs = attrs;
  }
  if (name === "run.info") {
    if (o.source !== undefined) {
      if (!(RUN_SOURCES as readonly unknown[]).includes(o.source))
        return { ok: false, error: `"source" must be one of ${RUN_SOURCES.join(", ")}` };
      event.source = o.source;
    }
    if (o.concurrency !== undefined) {
      if (typeof o.concurrency !== "number" || !Number.isInteger(o.concurrency) || o.concurrency < 1)
        return { ok: false, error: `"concurrency" must be a whole number of at least 1` };
      event.concurrency = o.concurrency;
    }
    if (o.revision !== undefined) {
      if (typeof o.revision !== "number" || !Number.isInteger(o.revision) || o.revision < 0)
        return { ok: false, error: `"revision" must be a whole number` };
      event.revision = o.revision;
    }
  }
  if (name === "arrange.item") {
    if (!(ITEM_ACTIONS as readonly unknown[]).includes(o.action)) return { ok: false, error: `"action" must be one of ${ITEM_ACTIONS.join(", ")}` };
    event.action = o.action;
    if (o.via !== undefined) {
      if (o.via !== "lookup" && o.via !== "skip") return { ok: false, error: `"via" must be lookup or skip` };
      event.via = o.via;
    }
  }
  if (name === "test.ended") {
    if (!(TEST_RESULTS as readonly unknown[]).includes(o.result))
      return { ok: false, error: `"result" must be one of ${TEST_RESULTS.join(", ")}` };
    event.result = o.result;
  }
  return { ok: true, event: event as unknown as GraphEvent };
}
