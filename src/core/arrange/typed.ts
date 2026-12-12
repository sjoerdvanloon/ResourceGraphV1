// Contract version 3: typed graphs. The caller sends a flat list of resources, each the JSON of one of its own classes
// (a UserSpec), linked by key; a worker makes them and answers with only the values it set (the user's id, its final
// name, its password), which the caller merges with what it sent into its final objects. Version 2 (contract.ts) stays
// for blueprints: there the service works out the resources from a recipe.
//
// Resource Graph never needs to know a class: it reads `key`, `kind`, `needs` and the status. The worker is in dotnet/.
// Secrets: a request never carries one. A result may (a generated password), named in `secrets`; the site drops those
// values as soon as it reads the file, so they are never shown or saved.
import type { GraphEvent } from "../events.ts";
import { mulberry32 } from "../rng.ts";
import { destroyWaves, REQUEST_FORMAT, RESULT_FORMAT, type DestroyPlan, type RequestAction, type ResultStatus } from "./contract.ts";

export const TYPED_VERSION = 3;
export const TYPED_STATUSES = ["created", "deleted", "failed", "skipped"] as const;
export type TypedStatus = (typeof TYPED_STATUSES)[number];
export const MAX_TYPED_RESOURCES = 10_000;

/** One resource to make. A link inside `spec` is `{ "$ref": "<key>" }`, and its key is in `needs` too. */
export interface TypedResource {
  key: string;
  kind: string;
  needs?: string[];
  spec: Record<string, unknown>;
}

/** One resource to destroy: what the arrange run set (without secrets), so the worker knows its ids. */
export interface TypedTarget {
  key: string;
  kind: string;
  needs?: string[];
  set: Record<string, unknown>;
  name?: string;
  externalId?: string;
}

export interface TypedRequest {
  format: typeof REQUEST_FORMAT;
  version: typeof TYPED_VERSION;
  action: RequestAction;
  requestId: string;
  /** What the run is called in the list. */
  name?: string;
  scope: { pipeline: string; suite?: string; test?: string };
  environment: string;
  options?: { concurrency?: number; retries?: number };
  /** To arrange. */
  graph?: { resources: TypedResource[] };
  /** To destroy: an earlier run the worker still knows, or the resources themselves. */
  target?: { runId: string } | { resources: TypedTarget[] };
}

export interface TypedResultResource {
  key: string;
  kind: string;
  status: TypedStatus;
  needs?: string[];
  name?: string;
  externalId?: string;
  /** Only what the worker set. */
  set?: Record<string, unknown>;
  /** The names in `set` that are secret. */
  secrets?: string[];
  error?: string;
}

export interface TypedResult {
  format: typeof RESULT_FORMAT;
  version: typeof TYPED_VERSION;
  action: RequestAction;
  requestId: string;
  runId: string;
  name?: string;
  status: ResultStatus;
  startedAt?: string;
  endedAt?: string;
  resources: TypedResultResource[];
  events?: GraphEvent[];
}

// ------------------------------------------------------------ JSON Schema (draft 2020-12)

const ID = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$" } as const;
const NEEDS = { type: "array", items: ID, uniqueItems: true, description: "Keys of the resources that must exist first" } as const;

export const TYPED_REQUEST_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://resourcegraph.sjoerdvanloon.nl/schemas/arrange-request.v3.json",
  title: "Resource Graph arrange or destroy request, version 3: a typed graph",
  type: "object",
  required: ["format", "version", "action", "requestId", "scope", "environment"],
  additionalProperties: false,
  allOf: [
    { if: { properties: { action: { const: "arrange" } } }, then: { required: ["graph"] } },
    { if: { properties: { action: { const: "destroy" } } }, then: { required: ["target"] } },
  ],
  properties: {
    format: { const: REQUEST_FORMAT },
    version: { const: TYPED_VERSION },
    action: { enum: ["arrange", "destroy"] },
    requestId: ID,
    name: { type: "string", minLength: 1, maxLength: 120 },
    scope: {
      type: "object",
      required: ["pipeline"],
      additionalProperties: false,
      properties: { pipeline: ID, suite: { type: "string", maxLength: 100 }, test: { type: "string", maxLength: 200 } },
    },
    environment: ID,
    options: {
      type: "object",
      additionalProperties: false,
      properties: { concurrency: { type: "integer", minimum: 1, maximum: 64 }, retries: { type: "integer", minimum: 0, maximum: 10 } },
    },
    graph: {
      type: "object",
      required: ["resources"],
      additionalProperties: false,
      properties: {
        resources: {
          type: "array",
          minItems: 1,
          maxItems: MAX_TYPED_RESOURCES,
          items: {
            type: "object",
            required: ["key", "kind", "spec"],
            additionalProperties: false,
            properties: {
              key: ID,
              kind: ID,
              needs: NEEDS,
              spec: { type: "object", description: 'The caller\'s class as JSON. A link to another resource is { "$ref": "<key>" }' },
            },
          },
        },
      },
    },
    target: {
      oneOf: [
        { type: "object", required: ["runId"], additionalProperties: false, properties: { runId: { type: "string", minLength: 1, maxLength: 200 } } },
        {
          type: "object",
          required: ["resources"],
          additionalProperties: false,
          properties: {
            resources: {
              type: "array",
              minItems: 1,
              maxItems: MAX_TYPED_RESOURCES,
              items: {
                type: "object",
                required: ["key", "kind", "set"],
                additionalProperties: false,
                properties: { key: ID, kind: ID, needs: NEEDS, set: { type: "object" }, name: { type: "string" }, externalId: { type: "string" } },
              },
            },
          },
        },
      ],
    },
  },
} as const;

export const TYPED_RESULT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://resourcegraph.sjoerdvanloon.nl/schemas/arrange-result.v3.json",
  title: "Resource Graph arrange or destroy result, version 3: the values the worker set",
  type: "object",
  required: ["format", "version", "action", "requestId", "runId", "status", "resources"],
  properties: {
    format: { const: RESULT_FORMAT },
    version: { const: TYPED_VERSION },
    action: { enum: ["arrange", "destroy"] },
    requestId: ID,
    runId: { type: "string" },
    name: { type: "string" },
    status: { enum: ["queued", "running", "ready", "failed", "destroyed"] },
    startedAt: { type: "string", format: "date-time" },
    endedAt: { type: "string", format: "date-time" },
    resources: {
      type: "array",
      items: {
        type: "object",
        required: ["key", "kind", "status"],
        properties: {
          key: ID,
          kind: ID,
          status: { enum: [...TYPED_STATUSES], description: "skipped: something it needs failed, so it was never tried" },
          needs: NEEDS,
          name: { type: "string" },
          externalId: { type: "string" },
          set: { type: "object", description: "Only the values the worker set; the caller merges them with what it sent" },
          secrets: { type: "array", items: { type: "string" }, description: "Names in `set` that are secret: handed over once, never in an event" },
          error: { type: "string" },
        },
      },
    },
    events: { type: "array", items: { type: "object", required: ["event"] } },
  },
} as const;

// ------------------------------------------------------------ reading

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const SECRET_KEY = /(secret|token|password|passwd|apikey|api_key|authorization|credential)/i;
const REQUEST_FIELDS = ["format", "version", "action", "requestId", "name", "scope", "environment", "options", "graph", "target"];

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Is this JSON a version 3 request or result? (Version 1 and 2 go to contract.ts.) */
export function isTyped(json: unknown): boolean {
  return isObject(json) && (json.format === REQUEST_FORMAT || json.format === RESULT_FORMAT) && json.version === TYPED_VERSION;
}

/** Every `$ref` in a value, and every field whose name looks like a secret. */
function scan(value: unknown, path: string, refs: Set<string>, secrets: string[]): void {
  if (Array.isArray(value)) value.forEach((v, i) => scan(v, `${path}[${i}]`, refs, secrets));
  else if (isObject(value))
    for (const [k, v] of Object.entries(value)) {
      if (k === "$ref" && typeof v === "string") refs.add(v);
      if (SECRET_KEY.test(k)) secrets.push(`${path}.${k}`);
      scan(v, `${path}.${k}`, refs, secrets);
    }
}

/** A cycle in `needs` as a list of keys ("a, b, a"), or undefined. Iterative: a chain may be thousands long. */
export function findCycle(resources: readonly { key: string; needs?: readonly string[] }[]): string[] | undefined {
  const needs = new Map(resources.map((r) => [r.key, r.needs ?? []]));
  const state = new Map<string, "open" | "done">();
  for (const root of needs.keys()) {
    if (state.has(root)) continue;
    const path = [{ key: root, next: 0 }];
    state.set(root, "open");
    while (path.length) {
      const top = path[path.length - 1];
      const child = needs.get(top.key)![top.next++];
      if (child === undefined) {
        state.set(top.key, "done");
        path.pop();
      } else if (state.get(child) === "open") return [...path.slice(path.findIndex((p) => p.key === child)).map((p) => p.key), child];
      else if (!state.has(child) && needs.has(child)) {
        state.set(child, "open");
        path.push({ key: child, next: 0 });
      }
    }
  }
  return undefined;
}

function checkResources(list: unknown, field: string, body: "spec" | "set", errors: string[]): void {
  if (!Array.isArray(list) || !list.length) {
    errors.push(`"${field}" must be a list with at least one resource.`);
    return;
  }
  if (list.length > MAX_TYPED_RESOURCES) {
    errors.push(`"${field}" holds ${list.length} resources; the most is ${MAX_TYPED_RESOURCES}.`);
    return;
  }
  const keys = new Set<string>();
  const before = errors.length;
  list.forEach((r: unknown, i) => {
    const at = `${field}[${i}]`;
    if (!isObject(r)) return errors.push(`"${at}" must be an object.`);
    if (typeof r.key !== "string" || !ID_RE.test(r.key)) errors.push(`"${at}.key" must be 1 to 100 letters, digits, ".", "_", ":" or "-".`);
    else if (keys.has(r.key)) errors.push(`The key "${r.key}" is used twice.`);
    else keys.add(r.key);
    if (typeof r.kind !== "string" || !ID_RE.test(r.kind)) errors.push(`"${at}.kind" must name a kind ("user").`);
    if (!isObject(r[body])) errors.push(`"${at}.${body}" must be an object.`);
    if (r.needs !== undefined && (!Array.isArray(r.needs) || r.needs.some((n) => typeof n !== "string"))) errors.push(`"${at}.needs" must be a list of keys.`);
  });
  if (errors.length > before) return;
  const resources = list as (TypedResource & TypedTarget)[];
  for (const r of resources) {
    const needs = new Set(r.needs ?? []);
    // A destroy may name a part of a graph; what it leaves out simply stays.
    if (body === "spec") for (const n of needs) if (!keys.has(n)) errors.push(`"${r.key}" needs "${n}", which is not in the graph.`);
    const refs = new Set<string>();
    const secrets: string[] = [];
    scan(r[body], `${r.key}.${body}`, refs, secrets);
    if (body === "spec") for (const ref of refs) if (!needs.has(ref)) errors.push(`"${r.key}" links to "${ref}", which is not in its "needs".`);
    for (const s of secrets) errors.push(`"${s}" looks like a secret; a request never carries secrets (the worker makes them).`);
  }
  const cycle = findCycle(resources);
  if (cycle) errors.push(`These need each other, so none can go first: ${cycle.join(" → ")}.`);
}

/** Checks a version 3 request, with the problems as sentences. */
export function parseTypedRequest(input: unknown): { ok: true; request: TypedRequest } | { ok: false; errors: string[] } {
  if (!isObject(input) || input.format !== REQUEST_FORMAT || input.version !== TYPED_VERSION) return { ok: false, errors: [`This is not a version ${TYPED_VERSION} arrange request.`] };
  const errors: string[] = [];
  for (const k of Object.keys(input)) if (!REQUEST_FIELDS.includes(k)) errors.push(`"${k}" is not a field of a version ${TYPED_VERSION} request.`);
  if (typeof input.requestId !== "string" || !ID_RE.test(input.requestId)) errors.push(`"requestId" must be 1 to 100 letters, digits, ".", "_", ":" or "-".`);
  if (input.name !== undefined && (typeof input.name !== "string" || !input.name || input.name.length > 120)) errors.push(`"name" must be 1 to 120 characters.`);
  if (typeof input.environment !== "string" || !ID_RE.test(input.environment)) errors.push(`"environment" must name a test environment ("test-03").`);
  const scope = input.scope;
  if (!isObject(scope) || typeof scope.pipeline !== "string" || !ID_RE.test(scope.pipeline)) errors.push(`"scope" must say at least which pipeline: { "pipeline": "482" }.`);
  else for (const k of ["suite", "test"]) if (scope[k] !== undefined && typeof scope[k] !== "string") errors.push(`"scope.${k}" must be text.`);
  if (input.options !== undefined) {
    const o = input.options;
    const range = (key: string, min: number, max: number) => {
      const v = (o as Obj)[key];
      if (v !== undefined && (!Number.isInteger(v) || (v as number) < min || (v as number) > max)) errors.push(`"options.${key}" must be from ${min} to ${max}.`);
    };
    if (!isObject(o)) errors.push(`"options" must be an object.`);
    else {
      range("concurrency", 1, 64);
      range("retries", 0, 10);
    }
  }
  if (input.action === "arrange") checkResources(isObject(input.graph) ? input.graph.resources : undefined, "graph.resources", "spec", errors);
  else if (input.action === "destroy") {
    const t = input.target;
    if (isObject(t) && "runId" in t) {
      if (typeof t.runId !== "string" || !t.runId) errors.push(`"target.runId" must name a run.`);
    } else checkResources(isObject(t) ? t.resources : undefined, "target.resources", "set", errors);
  } else errors.push(`"action" must be "arrange" or "destroy".`);
  return errors.length ? { ok: false, errors } : { ok: true, request: input as unknown as TypedRequest };
}

/** Reads a version 3 result and drops every secret value: the site must not show or save them. */
export function parseTypedResult(input: unknown): { ok: true; result: TypedResult } | { ok: false; error: string } {
  if (!isObject(input) || input.format !== RESULT_FORMAT || input.version !== TYPED_VERSION) return { ok: false, error: `This is not a version ${TYPED_VERSION} arrange result.` };
  if (input.action !== "arrange" && input.action !== "destroy") return { ok: false, error: `"action" must be "arrange" or "destroy".` };
  if (typeof input.requestId !== "string") return { ok: false, error: `"requestId" is missing.` };
  if (!Array.isArray(input.resources) || input.resources.some((r) => !isObject(r) || typeof r.key !== "string" || typeof r.kind !== "string" || !(TYPED_STATUSES as readonly unknown[]).includes(r.status)))
    return { ok: false, error: `"resources" must be a list in which each has a key, a kind and a status.` };
  const resources = (input.resources as unknown as TypedResultResource[]).map((r) => {
    if (!r.set) return r;
    const secret = new Set(r.secrets ?? []);
    return { ...r, set: Object.fromEntries(Object.entries(r.set).filter(([k]) => !secret.has(k) && !SECRET_KEY.test(k))) };
  });
  return { ok: true, result: { ...(input as unknown as TypedResult), resources } };
}

// ------------------------------------------------------------ showing

/** What a resource is called before the worker has named it. */
function labelOf(r: TypedResource): string {
  return typeof r.spec.name === "string" && r.spec.name ? r.spec.name : r.key;
}

function words(kind: string): string {
  return kind.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
}

/** The wave each resource is made in: 1 when it needs nothing, else one more than the deepest thing it needs. */
export function typedWaves(resources: readonly { key: string; needs?: readonly string[] }[]): Map<string, number> {
  const wave = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const open = new Map<string, number>();
  const known = new Set(resources.map((r) => r.key));
  for (const r of resources) {
    const needs = [...new Set(r.needs ?? [])].filter((n) => known.has(n));
    open.set(r.key, needs.length);
    for (const n of needs) dependents.set(n, [...(dependents.get(n) ?? []), r.key]);
  }
  const queue = resources.filter((r) => !open.get(r.key)).map((r) => r.key);
  for (const k of queue) wave.set(k, 1);
  for (let i = 0; i < queue.length; i++)
    for (const d of dependents.get(queue[i]) ?? []) {
      wave.set(d, Math.max(wave.get(d) ?? 1, wave.get(queue[i])! + 1));
      open.set(d, open.get(d)! - 1);
      if (open.get(d) === 0) queue.push(d);
    }
  return wave;
}

/** Plays an arrange request against a made-up API, in the events a worker would send: for opening a request file. */
export function simulateTyped(request: TypedRequest, options: { seed?: number; name?: string; t0?: number } = {}): GraphEvent[] {
  const resources = request.graph?.resources ?? [];
  const rng = mulberry32((options.seed ?? 1) * 7_919 + 17);
  const t0 = options.t0 ?? 0;
  const concurrency = request.options?.concurrency ?? 8;
  const wave = typedWaves(resources);
  const events: GraphEvent[] = [{ event: "run.info", ts: t0, name: options.name ?? request.name, source: "simulated", concurrency, action: "arrange", request: request.requestId, suite: request.scope.suite }];
  for (const r of resources) events.push({ event: "resource.discovered", ts: t0, id: r.key, type: r.kind, label: labelOf(r) });
  for (const r of resources) for (const n of new Set(r.needs ?? [])) events.push({ event: "edge.added", ts: t0, from: r.key, to: n, kind: "depends" });
  const doneAt = new Map<string, number>();
  const slots = Array.from({ length: concurrency }, () => t0);
  const order = [...resources].sort((a, b) => wave.get(a.key)! - wave.get(b.key)!);
  order.forEach((r, i) => {
    const ready = Math.max(t0, ...(r.needs ?? []).map((n) => doneAt.get(n)!));
    const slot = slots.indexOf(Math.min(...slots));
    const start = Math.max(ready, slots[slot]);
    const end = start + 180 + rng() * 520;
    slots[slot] = end;
    doneAt.set(r.key, end);
    const call = `c${i + 1}`;
    events.push({ event: "resource.ready", ts: ready, id: r.key });
    events.push({
      event: "call.started",
      ts: start,
      call,
      resource: r.key,
      label: labelOf(r),
      operation: `create${words(r.kind).replace(/ /g, "")}`,
      collection: words(r.kind),
      attrs: { node: r.key, kind: r.kind, wave: String(wave.get(r.key)) },
    });
    events.push({ event: "call.succeeded", ts: end, call });
    events.push({ event: "arrange.item", ts: end, key: r.key, node: r.key, kind: r.kind, name: labelOf(r), externalId: `sim-${Math.floor(rng() * 0xffffff).toString(16).padStart(6, "0")}`, action: "created" });
  });
  return events.sort((a, b) => a.ts - b.ts);
}

/** The order a typed destroy runs in, for the destroy simulator. */
export function typedDestroyPlan(targets: readonly TypedTarget[]): DestroyPlan {
  const resources = targets.map((t) => ({ key: t.key, kind: t.kind, externalId: t.externalId ?? t.key, name: t.name ?? t.key, node: t.key, needs: t.needs }));
  return { resources, waves: destroyWaves(resources) };
}

/** The events of a result: its own when it has them, else its resources in their final state. */
export function eventsFromTypedResult(result: TypedResult): GraphEvent[] {
  if (result.events?.length) return [...result.events];
  const ts = Date.parse(result.endedAt ?? result.startedAt ?? "") || 0;
  const events: GraphEvent[] = [{ event: "run.info", ts, name: result.name ?? `Result ${result.requestId}`, source: "recorded", action: result.action, request: result.requestId }];
  for (const r of result.resources) {
    const failed = r.status === "failed" || r.status === "skipped";
    events.push({ event: "resource.discovered", ts, id: r.key, type: r.kind, label: r.name ?? r.key, state: failed ? "failed" : r.status === "deleted" ? "deleted" : "done" });
    events.push({ event: "arrange.item", ts, key: r.key, node: r.key, kind: r.kind, name: r.name ?? r.key, externalId: r.externalId, action: r.status === "created" || r.status === "deleted" ? r.status : "failed" });
  }
  const known = new Set(result.resources.map((r) => r.key));
  for (const r of result.resources) for (const n of r.needs ?? []) if (known.has(n)) events.push({ event: "edge.added", ts, from: r.key, to: n, kind: "depends" });
  return events;
}
