// Generated from src/core/arrange/contract.ts by `npm run recorder`; do not edit.
// The contract with a calling system (a test framework or pipeline): an ArrangeRequest asks for an arrangement to be
// arranged in a test environment; an ArrangeResult says how it went and hands over the final names and external ids.
// Version 1. The site opens both as files today; later a service takes requests over HTTP (AGENTS.md, "Later: running
// as a service") and runs them with the same headless runner. A request never carries secrets: the adapters' secrets
// are configured per environment on the server.

import {
  buildHandles,
  expand,
  nameTag,
  resolve,
  runTag,

} from "./arrange-blueprint.mjs";

export const REQUEST_FORMAT = "resourcegraph.arrange-request";
export const RESULT_FORMAT = "resourcegraph.arrange-result";
export const CONTRACT_VERSION = 1;

export const RESULT_STATUSES = ["queued", "running", "ready", "failed", "cleaned-up"]         ;

export const CLEANUP_OPTIONS = ["blueprint", "keep", "delete"]         ;

/** Which arrangement: inline (with the blocks it uses), or by id and optionally revision from the service's store. */

/** One resource in the result: what the tests get, and where it came from. */

/** The naming tags for a request: the run tag from the request id, the scope as given. */
export function namingFor(request                                             )         {
  return { run: runTag(request.requestId), pipeline: request.scope.pipeline, suite: request.scope.suite, test: request.scope.test };
}

// ------------------------------------------------------------ JSON Schema (draft 2020-12)

const ID = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$" }         ;

export const ARRANGE_REQUEST_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://resourcegraph.sjoerdvanloon.nl/schemas/arrange-request.v1.json",
  title: "Resource Graph arrange request, version 1",
  type: "object",
  required: ["format", "version", "requestId", "arrangement", "scope", "environment"],
  additionalProperties: false,
  properties: {
    format: { const: REQUEST_FORMAT },
    version: { const: CONTRACT_VERSION },
    requestId: ID,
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
}         ;

const RESOURCE_SCHEMA = {
  type: "object",
  required: ["key", "node", "kind", "name", "action", "handle", "reuse", "cleanup"],
  properties: {
    key: { type: "string" },
    node: { type: "string" },
    kind: { type: "string" },
    name: { type: "string" },
    externalId: { type: "string" },
    action: { enum: ["created", "reused", "failed"] },
    via: { enum: ["lookup", "skip"] },
    handle: { type: "string" },
    index: { type: "integer", minimum: 0 },
    reuse: { enum: ["test", "suite", "pipeline"] },
    cleanup: { enum: ["keep", "delete"] },
  },
}         ;

export const ARRANGE_RESULT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://resourcegraph.sjoerdvanloon.nl/schemas/arrange-result.v1.json",
  title: "Resource Graph arrange result, version 1",
  type: "object",
  required: ["format", "version", "requestId", "runId", "status", "arrangement", "handles", "resources", "errors"],
  properties: {
    format: { const: RESULT_FORMAT },
    version: { const: CONTRACT_VERSION },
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
}         ;

// ------------------------------------------------------------ reading files

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const SECRET_KEY = /(secret|token|password|passwd|apikey|api_key|authorization|credential)/i;

/** Names any field whose name looks like a secret: a request must not carry them. */
function secretFields(value         , path = "")           {
  if (!value || typeof value !== "object") return [];
  const found           = [];
  for (const [k, v] of Object.entries(value                           )) {
    const p = path ? `${path}.${k}` : k;
    if (SECRET_KEY.test(k)) found.push(p);
    if (typeof v === "object") found.push(...secretFields(v, p));
  }
  return found;
}

/** Checks a request the way the JSON Schema does, with the problems as sentences. */
export function parseArrangeRequest(input         )                                                                          {
  const errors           = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, errors: ["A request is one JSON object."] };
  const o = input                           ;
  if (o.format !== REQUEST_FORMAT) return { ok: false, errors: [`This is not an arrange request (format "${REQUEST_FORMAT}").`] };
  if (o.version !== CONTRACT_VERSION) errors.push(`Version ${String(o.version)} is not supported; this reads version ${CONTRACT_VERSION}.`);
  for (const k of Object.keys(o)) if (!["format", "version", "requestId", "arrangement", "scope", "environment", "options", "callback"].includes(k)) errors.push(`"${k}" is not a field of a request.`);
  if (typeof o.requestId !== "string" || !ID_RE.test(o.requestId)) errors.push(`"requestId" must be 1 to 100 letters, digits, ".", "_", ":" or "-".`);
  if (typeof o.environment !== "string" || !ID_RE.test(o.environment)) errors.push(`"environment" must name a test environment ("test-03").`);
  const scope = o.scope                                       ;
  if (!scope || typeof scope !== "object") errors.push(`"scope" must say at least which pipeline: { "pipeline": "482" }.`);
  else {
    if (typeof scope.pipeline !== "string" || !ID_RE.test(scope.pipeline)) errors.push(`"scope.pipeline" must be an id ("482").`);
    for (const k of ["suite", "test"]) if (scope[k] !== undefined && typeof scope[k] !== "string") errors.push(`"scope.${k}" must be text.`);
  }
  const a = o.arrangement                                       ;
  if (!a || typeof a !== "object") errors.push(`"arrangement" must be { "inline": … } or { "ref": { "id": … } }.`);
  else if ("inline" in a) {
    const inline = a.inline                                       ;
    if (!inline || typeof inline !== "object" || typeof inline.id !== "string" || !Array.isArray(inline.nodes)) errors.push(`"arrangement.inline" must be an arrangement with an id and nodes.`);
    if (a.blocks !== undefined && !Array.isArray(a.blocks)) errors.push(`"arrangement.blocks" must be a list of blocks.`);
  } else if ("ref" in a) {
    const ref = a.ref                                       ;
    if (!ref || typeof ref.id !== "string") errors.push(`"arrangement.ref.id" must name an arrangement.`);
    else if (ref.revision !== undefined && (!Number.isInteger(ref.revision) || (ref.revision          ) < 1)) errors.push(`"arrangement.ref.revision" must be a whole number from 1.`);
  } else errors.push(`"arrangement" must be { "inline": … } or { "ref": { "id": … } }.`);
  const opts = o.options                                       ;
  if (opts !== undefined) {
    if (!opts || typeof opts !== "object") errors.push(`"options" must be an object.`);
    else {
      if (opts.concurrency !== undefined && (!Number.isInteger(opts.concurrency) || (opts.concurrency          ) < 1 || (opts.concurrency          ) > 64)) errors.push(`"options.concurrency" must be from 1 to 64.`);
      if (opts.retries !== undefined && (!Number.isInteger(opts.retries) || (opts.retries          ) < 0 || (opts.retries          ) > 10)) errors.push(`"options.retries" must be from 0 to 10.`);
      if (opts.cleanup !== undefined && !(CLEANUP_OPTIONS                      ).includes(opts.cleanup)) errors.push(`"options.cleanup" must be ${CLEANUP_OPTIONS.join(", ")}.`);
    }
  }
  if (o.callback !== undefined) {
    const url = (o.callback                                  )?.url;
    if (typeof url !== "string" || !url.startsWith("https://")) errors.push(`"callback.url" must be an https address.`);
  }
  for (const p of secretFields(o)) errors.push(`"${p}" looks like a secret; a request never carries secrets (they are configured per environment on the server).`);
  return errors.length ? { ok: false, errors } : { ok: true, request: o                              };
}

/** Reads a result file (leniently: what the site needs to show it). */
export function parseArrangeResult(input         )                                                                     {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "A result is one JSON object." };
  const o = input                           ;
  if (o.format !== RESULT_FORMAT) return { ok: false, error: `This is not an arrange result (format "${RESULT_FORMAT}").` };
  if (o.version !== CONTRACT_VERSION) return { ok: false, error: `Version ${String(o.version)} is not supported; this reads version ${CONTRACT_VERSION}.` };
  if (!(RESULT_STATUSES                      ).includes(o.status)) return { ok: false, error: `"status" must be one of ${RESULT_STATUSES.join(", ")}.` };
  if (!Array.isArray(o.resources)) return { ok: false, error: `"resources" must be a list.` };
  return { ok: true, result: o                             };
}

// ------------------------------------------------------------ plan and result

/** The arrangement and blocks a request names, from the request itself or from the given store contents. */
export function requestedArrangement(
  request ,
  stored ,
)                                                                             {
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

/** What a request would arrange, with the final names, before anything runs. */
export function planRequest(request                , stored                                                                    )                                     {
  const found = requestedArrangement(request, stored);
  if ("error" in found) return { errors: [found.error] };
  const resolved = resolve(found.arrangement, found.blocks);
  if (resolved.errors.length) return { errors: resolved.errors };
  const naming = namingFor(request);
  return { arrangement: found.arrangement, resolved, items: expand(resolved, naming), naming };
}

/** The result from a run's events: every settled item (`arrange.item`) with its handle, and the handles object. */
export function resultFromEvents(
  meta ,
  resolved ,
  events ,
)                {
  const resources                   = [];
  const entities = new Map                ();
  const errors                          = [];
  const failedCalls = new Map                ();
  const callOf = new Map                  ();
  for (const e of events) {
    if (e.event === "call.started") callOf.set(e.call, e.resources ?? (e.resource ? [e.resource] : []));
    else if (e.event === "call.failed") for (const k of callOf.get(e.call) ?? []) failedCalls.set(k, e.error ?? "failed");
  }
  for (const e of events) {
    if (e.event !== "arrange.item") continue;
    const node = resolved.byId.get(e.node);
    const index = Number(e.key.slice(e.key.lastIndexOf("#") + 1));
    const r                 = {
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
    };
    resources.push(r);
    if (e.action === "failed") errors.push({ key: e.key, node: e.node, message: `${e.name}: ${failedCalls.get(e.key) ?? "it could not be made"}` });
    else entities.set(e.key, { id: e.externalId ?? e.key, name: e.name, kind: e.kind, externalId: e.externalId, node: e.node, action: e.action });
  }
  const status               = errors.length ? "failed" : "ready";
  return {
    format: RESULT_FORMAT,
    version: CONTRACT_VERSION,
    requestId: meta.requestId,
    runId: meta.runId,
  status,
    arrangement: { id: meta.arrangement.id, name: meta.arrangement.name, revision: meta.arrangement.revision },
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    handles: buildHandles(resolved, entities),
  resources,
  errors,
  };
}

/** A request for one of the site's arrangements, as an example file ("Download a request"). */
export function exampleRequest(arrangement             , pipeline        )                 {
  return {
    format: REQUEST_FORMAT,
    version: CONTRACT_VERSION,
    requestId: `${nameTag(arrangement.id)}-${nameTag(pipeline)}`,
    arrangement: { ref: { id: arrangement.id, revision: arrangement.revision } },
    scope: { pipeline, suite: arrangement.suite },
    environment: "test-03",
    options: { concurrency: arrangement.concurrency ?? 8, retries: 2, cleanup: "blueprint" },
  };
}
