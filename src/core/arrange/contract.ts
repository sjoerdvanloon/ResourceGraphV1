// The contract with a calling system (a test framework or pipeline): an ArrangeRequest asks for an arrangement to be
// arranged in a test environment; an ArrangeResult says how it went and hands over the final names and external ids.
// Version 1. The site opens both as files today; later a service takes requests over HTTP (AGENTS.md, "Later: running
// as a service") and runs them with the same headless runner. A request never carries secrets: the adapters' secrets
// are configured per environment on the server.
import type { GraphEvent, ItemAction } from "../events.ts";
import {
  buildHandles,
  expand,
  nameTag,
  resolve,
  runTag,
  type Arrangement,
  type Block,
  type Cleanup,
  type Entity,
  type Naming,
  type PlannedItem,
  type Resolved,
  type Reuse,
} from "./blueprint.ts";

export const REQUEST_FORMAT = "resourcegraph.arrange-request";
export const RESULT_FORMAT = "resourcegraph.arrange-result";
/** Version 2 adds `action` (arrange or destroy) and `target`; version 1 files are still read, as arrange. */
export const CONTRACT_VERSION = 2;
export const READ_VERSIONS: readonly number[] = [1, 2];

export const REQUEST_ACTIONS = ["arrange", "destroy"] as const;
export type RequestAction = (typeof REQUEST_ACTIONS)[number];

export const RESULT_STATUSES = ["queued", "running", "ready", "failed", "cleaned-up", "destroyed"] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];
export const CLEANUP_OPTIONS = ["blueprint", "keep", "delete"] as const;
export type CleanupOption = (typeof CLEANUP_OPTIONS)[number];

/** Which arrangement: inline (with the blocks it uses), or by id and optionally revision from the service's store. */
export type ArrangementSource = { inline: Arrangement; blocks?: Block[] } | { ref: { id: string; revision?: number } };

/** One resource a destroy request names: what the API knows it by, and (optionally) what it belongs to. */
export interface DestroyResource {
  key: string;
  kind: string;
  externalId: string;
  name?: string;
  /** The blueprint node it came from, when known: its wave sets the order. */
  node?: string;
  /** Keys of the resources it belongs to (a membership's group): it is deleted before them. */
  needs?: string[];
}

/** What a destroy request tears down: everything an earlier run made, or a graph of resources with external ids. */
export type DestroyTarget = { runId: string } | { resources: DestroyResource[] };

export interface ArrangeRequest {
  format: typeof REQUEST_FORMAT;
  /** 1 or 2; a version 1 request is always an arrange. */
  version: 1 | 2;
  /** Arrange (the default, and the only action in version 1) or destroy. */
  action?: RequestAction;
  /** The caller's id for this request; the same id gives the same run tag, so names are reproducible. */
  requestId: string;
  /** What to arrange (required to arrange). For a destroy it is optional and only gives the order. */
  arrangement?: ArrangementSource;
  /** What to destroy (required to destroy). */
  target?: DestroyTarget;
  /** Where the data is shared: per pipeline, suite and (for per-test items) test. */
  scope: { pipeline: string; suite?: string; test?: string };
  /** The test environment by name ("test-03"); its API address and secrets are configured on the server. */
  environment: string;
  options?: {
    concurrency?: number;
    retries?: number;
    /** "blueprint": each item as its blueprint says (default); "keep": keep everything; "delete": delete what this run made. */
    cleanup?: CleanupOption;
  };
  /** Where the service posts the result when it is ready or failed (https only). */
  callback?: { url: string };
}

/** One resource in the result: what the tests get, and where it came from. */
export interface ResultResource {
  /** `cases#0`: unique in the run. */
  key: string;
  /** The blueprint node it came from. */
  node: string;
  kind: string;
  /** Its final name in the test environment. */
  name: string;
  /** The id the test API gave it. */
  externalId?: string;
  action: ItemAction;
  /** Reused: found by name (lookup) or known to be there (skip). */
  via?: "lookup" | "skip";
  /** The handle the tests find it under (`users.reporter`), with its index when the node has several. */
  handle: string;
  index?: number;
  reuse: Reuse;
  cleanup: Cleanup;
  /** Keys of the resources it needed: the order to destroy them in when no blueprint says it. */
  needs?: string[];
}

export interface ArrangeResult {
  format: typeof RESULT_FORMAT;
  version: 1 | 2;
  /** Arrange or destroy (version 2; a version 1 result is an arrange). */
  action?: RequestAction;
  requestId: string;
  runId: string;
  status: ResultStatus;
  arrangement: { id: string; name: string; revision: number };
  startedAt?: string;
  endedAt?: string;
  /** What the tests get: `handles.users.reporter[0].externalId`. */
  handles: Record<string, unknown>;
  resources: ResultResource[];
  errors: { key?: string; node?: string; message: string }[];
  /** The run's events, when the result is a file to open (the site shows the run from them). */
  events?: GraphEvent[];
}

/** The naming tags for a request: the run tag from the request id, the scope as given. */
export function namingFor(request: Pick<ArrangeRequest, "requestId" | "scope">): Naming {
  return { run: runTag(request.requestId), pipeline: request.scope.pipeline, suite: request.scope.suite, test: request.scope.test };
}

// ------------------------------------------------------------ JSON Schema (draft 2020-12)

const ID = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$" } as const;

export const ARRANGE_REQUEST_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://resourcegraph.sjoerdvanloon.nl/schemas/arrange-request.v2.json",
  title: "Resource Graph arrange or destroy request, version 2",
  type: "object",
  required: ["format", "version", "action", "requestId", "scope", "environment"],
  additionalProperties: false,
  allOf: [
    { if: { properties: { action: { const: "arrange" } } }, then: { required: ["arrangement"] } },
    { if: { properties: { action: { const: "destroy" } } }, then: { required: ["target"] } },
  ],
  properties: {
    format: { const: REQUEST_FORMAT },
    version: { const: CONTRACT_VERSION },
    action: { enum: [...REQUEST_ACTIONS] },
    requestId: ID,
    target: {
      description: "What to destroy: every resource an earlier run made, or a graph of resources with their external ids",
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
              items: {
                type: "object",
                required: ["key", "kind", "externalId"],
                additionalProperties: false,
                properties: {
                  key: { type: "string" },
                  kind: { type: "string" },
                  externalId: { type: "string" },
                  name: { type: "string" },
                  node: { type: "string" },
                  needs: { type: "array", items: { type: "string" }, description: "Keys of the resources it belongs to; it is deleted before them" },
                },
              },
            },
          },
        },
      ],
    },
    arrangement: {
      oneOf: [
        {
          type: "object",
          required: ["inline"],
          additionalProperties: false,
          properties: {
            inline: { type: "object", description: "An arrangement as in the resourcegraph.arrange file format", required: ["id", "name", "suite", "nodes"] },
            blocks: { type: "array", items: { type: "object", required: ["id", "node"] } },
          },
        },
        {
          type: "object",
          required: ["ref"],
          additionalProperties: false,
          properties: { ref: { type: "object", required: ["id"], additionalProperties: false, properties: { id: ID, revision: { type: "integer", minimum: 1 } } } },
        },
      ],
    },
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
      properties: {
        concurrency: { type: "integer", minimum: 1, maximum: 64 },
        retries: { type: "integer", minimum: 0, maximum: 10 },
        cleanup: { enum: [...CLEANUP_OPTIONS] },
      },
    },
    callback: { type: "object", required: ["url"], additionalProperties: false, properties: { url: { type: "string", format: "uri", pattern: "^https://" } } },
  },
} as const;

const RESOURCE_SCHEMA = {
  type: "object",
  required: ["key", "node", "kind", "name", "action", "handle", "reuse", "cleanup"],
  properties: {
    key: { type: "string" },
    node: { type: "string" },
    kind: { type: "string" },
    name: { type: "string" },
    externalId: { type: "string" },
    action: { enum: ["created", "reused", "failed", "deleted"] },
    via: { enum: ["lookup", "skip"] },
    handle: { type: "string" },
    index: { type: "integer", minimum: 0 },
    reuse: { enum: ["test", "suite", "pipeline"] },
    cleanup: { enum: ["keep", "delete"] },
    needs: { type: "array", items: { type: "string" } },
  },
} as const;

export const ARRANGE_RESULT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://resourcegraph.sjoerdvanloon.nl/schemas/arrange-result.v2.json",
  title: "Resource Graph arrange or destroy result, version 2",
  type: "object",
  required: ["format", "version", "action", "requestId", "runId", "status", "arrangement", "handles", "resources", "errors"],
  properties: {
    format: { const: RESULT_FORMAT },
    version: { const: CONTRACT_VERSION },
    action: { enum: [...REQUEST_ACTIONS] },
    requestId: ID,
    runId: { type: "string" },
    status: { enum: [...RESULT_STATUSES] },
    arrangement: { type: "object", required: ["id", "name", "revision"], properties: { id: { type: "string" }, name: { type: "string" }, revision: { type: "integer" } } },
    startedAt: { type: "string", format: "date-time" },
    endedAt: { type: "string", format: "date-time" },
    handles: { type: "object", description: "Each handle path holds a resource (as in resources, without key) or an array of them" },
    resources: { type: "array", items: RESOURCE_SCHEMA },
    errors: { type: "array", items: { type: "object", required: ["message"], properties: { key: { type: "string" }, node: { type: "string" }, message: { type: "string" } } } },
    events: { type: "array", description: "The run's events in the Resource Graph event format, version 2", items: { type: "object", required: ["event"] } },
  },
} as const;

// ------------------------------------------------------------ reading files

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const SECRET_KEY = /(secret|token|password|passwd|apikey|api_key|authorization|credential)/i;

/** Names any field whose name looks like a secret: a request must not carry them. */
function secretFields(value: unknown, path = ""): string[] {
  if (!value || typeof value !== "object") return [];
  const found: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const p = path ? `${path}.${k}` : k;
    if (SECRET_KEY.test(k)) found.push(p);
    if (typeof v === "object") found.push(...secretFields(v, p));
  }
  return found;
}

/** Checks a request the way the JSON Schema does, with the problems as sentences. */
export function parseArrangeRequest(input: unknown): { ok: true; request: ArrangeRequest } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, errors: ["A request is one JSON object."] };
  const o = input as Record<string, unknown>;
  if (o.format !== REQUEST_FORMAT) return { ok: false, errors: [`This is not an arrange request (format "${REQUEST_FORMAT}").`] };
  if (!READ_VERSIONS.includes(o.version as number)) errors.push(`Version ${String(o.version)} is not supported; this reads versions ${READ_VERSIONS.join(" and ")}.`);
  const fields = ["format", "version", "requestId", "arrangement", "scope", "environment", "options", "callback", ...(o.version === 1 ? [] : ["action", "target"])];
  for (const k of Object.keys(o)) if (!fields.includes(k)) errors.push(`"${k}" is not a field of a version ${String(o.version)} request.`);
  const action: RequestAction = o.version === 1 ? "arrange" : (o.action as RequestAction);
  if (o.version !== 1 && !(REQUEST_ACTIONS as readonly unknown[]).includes(o.action)) errors.push(`"action" must be "arrange" or "destroy".`);
  if (action === "destroy") {
    const t = o.target as Record<string, unknown> | undefined;
    if (!t || typeof t !== "object") errors.push(`A destroy needs "target": { "runId": … } or { "resources": [ … ] }.`);
    else if ("runId" in t) {
      if (typeof t.runId !== "string" || !t.runId) errors.push(`"target.runId" must name a run.`);
    } else if (Array.isArray(t.resources) && t.resources.length) {
      t.resources.forEach((r: unknown, i: number) => {
        const x = r as Record<string, unknown> | null;
        if (!x || typeof x.key !== "string" || typeof x.kind !== "string" || typeof x.externalId !== "string" || !x.externalId)
          errors.push(`"target.resources[${i}]" needs "key", "kind" and "externalId".`);
        else if (x.needs !== undefined && (!Array.isArray(x.needs) || x.needs.some((n) => typeof n !== "string"))) errors.push(`"target.resources[${i}].needs" must be a list of keys.`);
      });
    } else errors.push(`"target" must be { "runId": … } or { "resources": [ … ] } with at least one resource.`);
  }
  if (typeof o.requestId !== "string" || !ID_RE.test(o.requestId)) errors.push(`"requestId" must be 1 to 100 letters, digits, ".", "_", ":" or "-".`);
  if (typeof o.environment !== "string" || !ID_RE.test(o.environment)) errors.push(`"environment" must name a test environment ("test-03").`);
  const scope = o.scope as Record<string, unknown> | undefined;
  if (!scope || typeof scope !== "object") errors.push(`"scope" must say at least which pipeline: { "pipeline": "482" }.`);
  else {
    if (typeof scope.pipeline !== "string" || !ID_RE.test(scope.pipeline)) errors.push(`"scope.pipeline" must be an id ("482").`);
    for (const k of ["suite", "test"]) if (scope[k] !== undefined && typeof scope[k] !== "string") errors.push(`"scope.${k}" must be text.`);
  }
  const a = o.arrangement as Record<string, unknown> | undefined;
  if (a === undefined && action === "destroy") {
    // A destroy without an arrangement deletes in the order of `needs`, or by kind.
  } else if (!a || typeof a !== "object") errors.push(`"arrangement" must be { "inline": … } or { "ref": { "id": … } }.`);
  else if ("inline" in a) {
    const inline = a.inline as Record<string, unknown> | undefined;
    if (!inline || typeof inline !== "object" || typeof inline.id !== "string" || !Array.isArray(inline.nodes)) errors.push(`"arrangement.inline" must be an arrangement with an id and nodes.`);
    if (a.blocks !== undefined && !Array.isArray(a.blocks)) errors.push(`"arrangement.blocks" must be a list of blocks.`);
  } else if ("ref" in a) {
    const ref = a.ref as Record<string, unknown> | undefined;
    if (!ref || typeof ref.id !== "string") errors.push(`"arrangement.ref.id" must name an arrangement.`);
    else if (ref.revision !== undefined && (!Number.isInteger(ref.revision) || (ref.revision as number) < 1)) errors.push(`"arrangement.ref.revision" must be a whole number from 1.`);
  } else errors.push(`"arrangement" must be { "inline": … } or { "ref": { "id": … } }.`);
  const opts = o.options as Record<string, unknown> | undefined;
  if (opts !== undefined) {
    if (!opts || typeof opts !== "object") errors.push(`"options" must be an object.`);
    else {
      if (opts.concurrency !== undefined && (!Number.isInteger(opts.concurrency) || (opts.concurrency as number) < 1 || (opts.concurrency as number) > 64)) errors.push(`"options.concurrency" must be from 1 to 64.`);
      if (opts.retries !== undefined && (!Number.isInteger(opts.retries) || (opts.retries as number) < 0 || (opts.retries as number) > 10)) errors.push(`"options.retries" must be from 0 to 10.`);
      if (opts.cleanup !== undefined && !(CLEANUP_OPTIONS as readonly unknown[]).includes(opts.cleanup)) errors.push(`"options.cleanup" must be ${CLEANUP_OPTIONS.join(", ")}.`);
    }
  }
  if (o.callback !== undefined) {
    const url = (o.callback as Record<string, unknown> | null)?.url;
    if (typeof url !== "string" || !url.startsWith("https://")) errors.push(`"callback.url" must be an https address.`);
  }
  for (const p of secretFields(o)) errors.push(`"${p}" looks like a secret; a request never carries secrets (they are configured per environment on the server).`);
  return errors.length ? { ok: false, errors } : { ok: true, request: { ...(o as unknown as ArrangeRequest), action } };
}

/** What a request does: version 1 is always an arrange. */
export function requestAction(request: Pick<ArrangeRequest, "action">): RequestAction {
  return request.action ?? "arrange";
}

/** Reads a result file (leniently: what the site needs to show it). */
export function parseArrangeResult(input: unknown): { ok: true; result: ArrangeResult } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "A result is one JSON object." };
  const o = input as Record<string, unknown>;
  if (o.format !== RESULT_FORMAT) return { ok: false, error: `This is not an arrange result (format "${RESULT_FORMAT}").` };
  if (!READ_VERSIONS.includes(o.version as number)) return { ok: false, error: `Version ${String(o.version)} is not supported; this reads versions ${READ_VERSIONS.join(" and ")}.` };
  if (!(RESULT_STATUSES as readonly unknown[]).includes(o.status)) return { ok: false, error: `"status" must be one of ${RESULT_STATUSES.join(", ")}.` };
  if (!Array.isArray(o.resources)) return { ok: false, error: `"resources" must be a list.` };
  return { ok: true, result: o as unknown as ArrangeResult };
}

// ------------------------------------------------------------ plan and result

/** The arrangement and blocks a request names, from the request itself or from the given store contents. */
export function requestedArrangement(
  request: ArrangeRequest,
  stored: { arrangements: readonly Arrangement[]; blocks: readonly Block[] },
): { arrangement: Arrangement; blocks: readonly Block[] } | { error: string } {
  if (!request.arrangement) return { error: "The request names no arrangement." };
  if ("inline" in request.arrangement) {
    const inline = request.arrangement.inline;
    return { arrangement: { ...inline, revision: inline.revision ?? 1, tests: inline.tests ?? 0, updatedAt: inline.updatedAt ?? "" }, blocks: request.arrangement.blocks ?? stored.blocks };
  }
  const ref = request.arrangement.ref;
  const found = stored.arrangements.find((a) => a.id === ref.id);
  if (!found) return { error: `There is no arrangement "${ref.id}".` };
  if (ref.revision !== undefined && ref.revision !== found.revision) return { error: `"${found.name}" is at revision ${found.revision}, not ${ref.revision}.` };
  return { arrangement: found, blocks: stored.blocks };
}

export interface RequestPlan {
  arrangement: Arrangement;
  resolved: Resolved;
  items: PlannedItem[];
  naming: Naming;
}

/** What a request would arrange, with the final names, before anything runs. */
export function planRequest(request: ArrangeRequest, stored: { arrangements: readonly Arrangement[]; blocks: readonly Block[] }): RequestPlan | { errors: string[] } {
  const found = requestedArrangement(request, stored);
  if ("error" in found) return { errors: [found.error] };
  const resolved = resolve(found.arrangement, found.blocks);
  if (resolved.errors.length) return { errors: resolved.errors };
  const naming = namingFor(request);
  return { arrangement: found.arrangement, resolved, items: expand(resolved, naming), naming };
}

/** The result from a run's events: every settled item (`arrange.item`) with its handle, and the handles object. */
export function resultFromEvents(
  meta: { requestId: string; runId: string; arrangement: Pick<Arrangement, "id" | "name" | "revision">; startedAt?: string; endedAt?: string; action?: RequestAction },
  resolved: Resolved | undefined,
  events: readonly GraphEvent[],
): ArrangeResult {
  const resources: ResultResource[] = [];
  const entities = new Map<string, Entity>();
  const errors: ArrangeResult["errors"] = [];
  const failedCalls = new Map<string, string>();
  const callOf = new Map<string, string[]>();
  const needs = new Map<string, string[]>();
  for (const e of events) {
    if (e.event === "edge.added" && e.kind === "depends") needs.set(e.from, [...(needs.get(e.from) ?? []), e.to]);
    if (e.event === "call.started") callOf.set(e.call, e.resources ?? (e.resource ? [e.resource] : []));
    else if (e.event === "call.failed") for (const k of callOf.get(e.call) ?? []) failedCalls.set(k, e.error ?? "failed");
  }
  for (const e of events) {
    if (e.event !== "arrange.item") continue;
    const node = resolved?.byId.get(e.node);
    const index = Number(e.key.slice(e.key.lastIndexOf("#") + 1));
    const r: ResultResource = {
      key: e.key,
      node: e.node,
      kind: e.kind,
      name: e.name,
      externalId: e.externalId,
      action: e.action,
      via: e.via,
      handle: node?.handle ?? e.node,
      index: node && node.count > 1 ? index : undefined,
      reuse: node?.reuse ?? "test",
      cleanup: node?.cleanup ?? "delete",
      // Only when no blueprint gives the order.
      needs: node ? undefined : needs.get(e.key),
    };
    resources.push(r);
    if (e.action === "failed") errors.push({ key: e.key, node: e.node, message: `${e.name}: ${failedCalls.get(e.key) ?? (meta.action === "destroy" ? "it could not be deleted" : "it could not be made")}` });
    else if (e.action !== "deleted") entities.set(e.key, { id: e.externalId ?? e.key, name: e.name, kind: e.kind, externalId: e.externalId, node: e.node, action: e.action });
  }
  const action = meta.action ?? "arrange";
  const status: ResultStatus = errors.length ? "failed" : action === "destroy" ? "destroyed" : "ready";
  return {
    format: RESULT_FORMAT,
    version: CONTRACT_VERSION,
    action,
    requestId: meta.requestId,
    runId: meta.runId,
    status,
    arrangement: { id: meta.arrangement.id, name: meta.arrangement.name, revision: meta.arrangement.revision },
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    // A destroy hands nothing over.
    handles: resolved && action === "arrange" ? buildHandles(resolved, entities) : {},
    resources,
    errors,
  };
}

// ------------------------------------------------------------ destroy

/**
 * Without a blueprint, the order by kind: cases and actors first, then permissions and memberships, then case types,
 * teams, groups and users. A higher number is deleted earlier. Unknown kinds go last.
 */
export const DESTROY_LEVEL_BY_KIND: Readonly<Record<string, number>> = { Case: 3, Actor: 3, Permission: 2, Membership: 2, CaseType: 1, Team: 1, Group: 1, User: 1 };

/** What a destroy of an earlier run tears down: everything that run made (never what it reused), with its order. */
export function destroyTargetsFromResult(result: Pick<ArrangeResult, "resources">): DestroyResource[] {
  return result.resources
    .filter((r) => r.action === "created" && r.externalId)
    .map((r) => ({ key: r.key, kind: r.kind, externalId: r.externalId!, name: r.name, node: r.node, needs: r.needs }));
}

/**
 * The resources in the order they are deleted, in waves: everything in a wave at once, the next wave when it is done.
 * The deepest go first: by the blueprint's waves when it is known, else by `needs`, else by kind.
 */
export function destroyWaves(resources: readonly DestroyResource[], resolved?: Resolved): DestroyResource[][] {
  const byKey = new Map(resources.map((r) => [r.key, r]));
  const depth = new Map<string, number>();
  const level = (r: DestroyResource, seen = new Set<string>()): number => {
    const known = depth.get(r.key);
    if (known !== undefined) return known;
    let d: number;
    const node = r.node ? resolved?.byId.get(r.node) : undefined;
    if (node) d = node.wave;
    else if (r.needs?.length) {
      seen.add(r.key);
      d = 1 + Math.max(0, ...r.needs.map((k) => byKey.get(k)).filter((n): n is DestroyResource => !!n && !seen.has(n.key)).map((n) => level(n, seen)));
    } else d = DESTROY_LEVEL_BY_KIND[r.kind] ?? 0;
    depth.set(r.key, d);
    return d;
  };
  const levels = new Map<number, DestroyResource[]>();
  for (const r of resources) {
    const d = level(r);
    levels.set(d, [...(levels.get(d) ?? []), r]);
  }
  return [...levels.keys()].sort((a, b) => b - a).map((d) => levels.get(d)!);
}

export interface DestroyPlan {
  resources: DestroyResource[];
  waves: DestroyResource[][];
  /** The arrangement the resources came from, when known (gives the order and the labels). */
  arrangement?: Arrangement;
  resolved?: Resolved;
}

/**
 * What a destroy request tears down, in order. `previous` finds an earlier run's result for `target.runId` (the site
 * from its saved runs, the service from its database).
 */
export function planDestroy(
  request: ArrangeRequest,
  stored: { arrangements: readonly Arrangement[]; blocks: readonly Block[] },
  previous?: (runId: string) => { result: Pick<ArrangeResult, "resources" | "arrangement"> } | undefined,
): DestroyPlan | { errors: string[] } {
  const target = request.target;
  if (!target) return { errors: ["A destroy needs a target."] };
  let resources: DestroyResource[];
  let arrangementId: string | undefined;
  if ("runId" in target) {
    const run = previous?.(target.runId);
    if (!run) return { errors: [`There is no run "${target.runId}" to destroy.`] };
    resources = destroyTargetsFromResult(run.result);
    arrangementId = run.result.arrangement.id;
  } else resources = target.resources.map((r) => ({ ...r }));
  if (!resources.length) return { errors: ["There is nothing to destroy: the run made nothing (what it reused stays)."] };
  let arrangement: Arrangement | undefined;
  let resolved: Resolved | undefined;
  const found = request.arrangement ? requestedArrangement(request, stored) : arrangementId ? requestedArrangement({ ...request, arrangement: { ref: { id: arrangementId } } }, stored) : undefined;
  if (found && !("error" in found)) {
    const r = resolve(found.arrangement, found.blocks);
    if (!r.errors.length) {
      arrangement = found.arrangement;
      resolved = r;
    }
  }
  return { resources, waves: destroyWaves(resources, resolved), arrangement, resolved };
}

/** A destroy request for everything an earlier run made. */
export function destroyRequest(runId: string, from: Pick<ArrangeRequest, "requestId" | "scope" | "environment">): ArrangeRequest {
  return {
    format: REQUEST_FORMAT,
    version: CONTRACT_VERSION,
    action: "destroy",
    requestId: `${from.requestId}-destroy`.slice(0, 100),
    target: { runId },
    scope: { ...from.scope },
    environment: from.environment,
  };
}

/** A request for one of the site's arrangements, as an example file ("Download a request"). */
export function exampleRequest(arrangement: Arrangement, pipeline: string): ArrangeRequest {
  return {
    format: REQUEST_FORMAT,
    version: CONTRACT_VERSION,
    action: "arrange",
    requestId: `${nameTag(arrangement.id)}-${nameTag(pipeline)}`,
    arrangement: { ref: { id: arrangement.id, revision: arrangement.revision } },
    scope: { pipeline, suite: arrangement.suite },
    environment: "test-03",
    options: { concurrency: arrangement.concurrency ?? 8, retries: 2, cleanup: "blueprint" },
  };
}
